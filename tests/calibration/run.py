"""Run from any directory: python tests/calibration/run.py path/to/memory-cards."""
import argparse
import csv
import json
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path(__file__).parent
parser=argparse.ArgumentParser()
parser.add_argument("binary",type=Path)
parser.add_argument("--check",action="store_true")
args=parser.parse_args()
binary=args.binary.resolve()
def rows(name):
    with (root / name).open(encoding="utf8") as stream:
        return list(csv.DictReader(stream, delimiter="\t"))

with tempfile.TemporaryDirectory() as temp:
    def call(verb, **data):
        proc = subprocess.run([binary, "-db", Path(temp)/"bank.db", verb],
                              input=json.dumps(data), capture_output=True,
                              encoding="utf8", check=True)
        return json.loads(proc.stdout)
    for card in rows("cards.tsv"):
        call("save", **card)
    for source in ("command", "command-demo"):
        call("link", source=source, target="binding", relation="requires")
    scores = dict(ranked_top1=0, top1=0, top3=0, abstain=0, ambiguous=0, omitted=0)
    for task in rows("tasks.tsv"):
        out = call("resolve", intent=task["intent"], project=task["project"])
        want = task["expected"]
        ids = [c["id"] for c in out.get("candidates", [])]
        if want == "-":
            scores["abstain"] += out["status"] == "no_match"
        elif want.startswith("?"):
            scores["ambiguous"] += out["status"] == "candidates" and set(want[1:].split(",")) <= set(ids)
        else:
            scores["ranked_top1"] += ids[:1] == [want]
            scores["top1"] += out.get("card", {}).get("id") == want
            scores["top3"] += want in ids
            if task["required"]:
                scores["omitted"] += task["required"] not in [c["id"] for c in out.get("dependencies", [])]
    print(json.dumps(scores))
    if args.check and (scores["ranked_top1"] < 25 or scores["top1"] < 25 or scores["top3"] < 25 or scores["abstain"] < 3 or scores["ambiguous"] < 2 or scores["omitted"]):
        sys.exit("calibration regression")
