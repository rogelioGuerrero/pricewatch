"""One-time, manual recovery. The full before/after hashes are pinned offline."""
import hashlib
import io
import json
import os
import sqlite3
import subprocess
import tarfile
import zipfile
from contextlib import closing
from datetime import date, timedelta
from pathlib import Path

import common
import history_store as hs

BEFORE = "3ab0c0f7170be13ea0876c0dd8507d016c38dc9ade6c6cf222cd5513c475cec5"
AFTER = "73ea8a161b62246e62dadf30712645b5911612b5c92760accb848912bdc90360"
ARTIFACTS = {
    14124267878: "b21a65b5c4c1cb9979a50d814ef5f8a1066f640a147860e09441ec2284b6ba53",
    14768038256: "baa47a2b58ade058d78b4770c778d8533cf1c8cb621d82f82ece3cef79eb7924",
    15326837201: "9c49631bf42508261debe970a54c81eb16aa3d591c4ad3b293969c1392eb8542",
    16006223222: "04e2e1e2ece4fe7194d764193f4b614924030e3058091cfb9d8f49f61db406cf",
}
STOCK = set(("104013 245214 279908 339827 353783 378350 435949 "
             "502855-0607766028561 507911 513521-0645470449753 "
             "514964-0060206070115 515901 517783-0770701337667 "
             "781060 999849-0607766998499").split())
SQL = "select sku,date,price,sign_price,saving,in_stock from prices"
META = "select sku,title,brand,category,slug,image from products"


def check(ok, message):
    if not ok:
        raise ValueError(message)


def download(artifact):
    api = "repos/rogelioGuerrero/pricewatch/actions/artifacts"
    raw = subprocess.check_output(["gh", "api", f"{api}/{artifact}/zip"])
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        return z.read("pricewatch-backup.tar.gz")


def history(fetch):
    # Only the pinned public catalog observations, never execute legacy HTML.
    for n in (19, 21, 22, 23, 24, 25, 26, 27, 28):
        day = f"2026-09-{n}"
        ref = "c2a3d54" if n == 19 else "3b5149b" if n < 28 else "e0e62a5"
        snap = json.loads(subprocess.check_output([
            "git", "show", f"{ref}:data/snapshots/{day}.json"]))
        check(snap["date"] == day and not snap.get("synthetic"), "invalid snapshot")
        for sku, p in snap["products"].items():
            if not p.get("_carried"):
                yield ((sku, day, p.get("price_SV"), p.get("sign_price_SV"),
                        p.get("saving_usd"), int(p.get("inventory_SV") == "in stock")),
                       (sku, p.get("title"), p.get("brand"), p.get("category"),
                        p.get("slug"), p.get("thumb_image")))
    refs = ("a135fec 42605bb 175a2f7 ded3b19 081451a 78f07e1 48cb407 e804944 "
            "4aff10a 32e10f1 f33a48d 1235594 e28164b d27c5f7 5aaf434")
    for i, ref in enumerate(refs.split()):
        day = (date(2026, 9, 29) + timedelta(days=i)).isoformat()
        html = subprocess.check_output(["git", "show", ref + ":docs/index.html"])
        obj = json.JSONDecoder().raw_decode(html.decode().split("const D = ", 1)[1])[0]
        check(obj["generated"] == day and obj["demo"] is False, "invalid build")
        for sku, series in obj["series"].items():
            for d, price, stock, saving in series:
                if d == day:
                    yield ((sku, d, price, None, float(saving), stock),
                           tuple(obj["products"][sku][k] for k in hs.META_COLS))
    for artifact, digest in ARTIFACTS.items():
        raw = fetch(artifact)
        check(hashlib.sha256(raw).hexdigest() == digest, "unexpected artifact")
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tar, \
                closing(sqlite3.connect(":memory:")) as src:
            src.deserialize(tar.extractfile("prices.db").read())
            src.execute("pragma query_only=on")
            meta = {r[0]: r for r in src.execute(META)}
            for name in sorted(tar.getnames()):
                if not name.startswith("snapshots/") or not name.endswith(".json"):
                    continue
                day = Path(name).stem
                snap = json.load(tar.extractfile(name))
                check(snap["date"] == day and not snap.get("synthetic"), "demo")
                for row in src.execute(SQL + " where date=?", (day,)):
                    item = snap["products"].get(row[0])
                    if item is not None and not item.get("_carried"):
                        yield row, meta[row[0]]


def local(db, digest):
    rows = list(db.execute(SQL + " order by date,sku"))
    products = list(db.execute(META + " order by sku"))
    check(hs._digest([rows, products]) == digest, "unexpected SQLite state")
    return {(r[0], r[1]): r for r in rows}, {r[0]: r for r in products}


def prepare(db, fetch):
    local(db, BEFORE)
    # Two backups cover Nov 29. Collapse identical rows only; latest metadata wins.
    unique = dict(history(fetch))
    items = sorted(unique.items(), key=lambda pair: pair[0][1], reverse=True)
    check(len(items) == 155249 and items[0][0][1] == "2026-12-06", "bad batch")
    with db:
        db.executemany("insert into prices values(?,?,?,?,?,?)", (r for r, _ in items))
        db.executemany("insert or ignore into products values(?,?,?,?,?,?)",
                       (p for _, p in items))
        return local(db, AFTER)


def read_remote():
    rows = {}
    for d, n in hs._remote_day_counts().items():
        rows.update({(sku, d): row for sku, row in hs._remote_day_rows(d, n).items()})
    products = {p["sku"]: tuple(p[k] for k in hs.META_COLS)
                for p in hs._fetch_all_meta()}
    return rows, products


def insert(table, cols, rows):
    for i in range(0, len(rows), 1000):
        _, code = common.sb_request("POST", table, prefer="return=minimal",
                                    body=[dict(zip(cols, r)) for r in rows[i:i + 1000]])
        check(code in (201, 204), f"insert {table} stopped: HTTP {code}")
    print(table, "inserted", len(rows), flush=True)


def sync(prices, products, original_meta):
    remote, meta = read_remote()
    # Allow identical rows from a partial retry. Never upsert a conflicting key.
    check(original_meta.items() <= meta.items() <= products.items(), "metadata drift")
    missing = [v for k, v in prices.items() if k not in remote]
    check(all(r[1] < "2026-12-07" for r in missing), "recent rows missing")
    diff = {k for k, row in remote.items() if not hs._same_price(prices.get(k), row)}
    print("Preflight: exact differences", sum(prices.get(k) != v
                                               for k, v in remote.items()),
          "after JSON serialization", len(diff), flush=True)
    check(not diff or diff == {(sku, "2026-12-13") for sku in STOCK}, "history drift")
    check(all(remote[k] == (*prices[k][:-1], 1) and prices[k][-1] == 0
              for k in diff), "not a stock-only change")
    insert("product_meta", hs.META_COLS,
           [v for k, v in products.items() if k not in meta])
    insert("price_history", hs.PRICE_COLS, missing)
    if diff:
        result, code = common.sb_request(
            "PATCH", "price_history", body={"in_stock": 0},
            prefer="return=representation",
            params={"date": "eq.2026-12-13", "in_stock": "eq.1",
                    "sku": "in.(" + ",".join(sorted(STOCK)) + ")"})
        check(code == 200 and len(result) == 15, "stock correction incomplete")
    actual, final_meta = read_remote()
    check(final_meta == products and actual.keys() == prices.keys()
          and all(hs._same_price(prices[k], v) for k, v in actual.items()),
          "remote verification failed")
    print("Verified 176998 prices, 3721 products, 15 stock corrections", flush=True)


if __name__ == "__main__":
    check(os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch"
          and os.environ.get("GITHUB_REF") == "refs/heads/main"
          and os.environ.get("CACHE_SOURCE") == "pwdata-49202709909-1"
          and common.sb_env()[0] == "https://quqjslcvqkdqgkazkixv.supabase.co",
          "unexpected production baseline")
    with closing(sqlite3.connect("file:data/prices.db?mode=rw", uri=True)) as conn:
        _, baseline = local(conn, BEFORE)
        sync(*prepare(conn, download), baseline)
