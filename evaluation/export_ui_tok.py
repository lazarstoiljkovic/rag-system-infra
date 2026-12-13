"""
Vremena unosa za korisnicku stranicu: `ui/snimljeno/tokovi.json`.

    AWS_PROFILE=lazar-private evaluation/.venv/bin/python evaluation/export_ui_tok.py [--date 2026-10-02]

Cita istoriju Step Functions-a (samo citanje; nista se ne pokrece ni ne
menja): za svaki dokument poslednje uspesno izvrsavanje toga dana, sa
ulaskom i izlaskom iz svakog koraka, svakim pozivom Lambde (i odbijenim, npr.
`Lambda.TooManyRequestsException`) i podizvrsavanjem Map koraka po delu.

Na stranicu ide samo ono sto ne otkriva nalog: imena koraka, vremena od
pocetka izvrsavanja, imena gresaka i `chunk_id`. Ulaz izvrsavanja (ime
bucket-a) i ARN-ovi se ne izvoze.

Istorija izvrsavanja se cuva 90 dana: prolazi od 2. 10. 2026. isticu oko
31. 12. 2026, pa izvoz treba pustiti pre toga.
"""

import argparse
import json
import os
import sys
from datetime import datetime
from typing import Any, Dict, List, Optional

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(ROOT, "lambda", "extract_and_prepare"))

from naming import document_id_from_key  # noqa: E402

UI_DIR = os.path.join(ROOT, "ui", "snimljeno")
REGION = "eu-central-1"


def history(sfn, arn: str) -> List[Dict[str, Any]]:
    events: List[Dict[str, Any]] = []
    for page in sfn.get_paginator("get_execution_history").paginate(executionArn=arn):
        events.extend(page["events"])
    return events


def _details(event: Dict[str, Any]) -> Dict[str, Any]:
    for key, value in event.items():
        if key.endswith("EventDetails"):
            return value
    return {}


def summarize_events(events: List[Dict[str, Any]], t0: datetime) -> Dict[str, Any]:
    """
    Koraci (ulaz/izlaz) i pozivi Lambde po koraku, u sekundama od `t0`.
    Poziv je par Scheduled -> Succeeded/Failed/TimedOut; odbijen poziv nosi
    ime greske.
    """
    def at(ev) -> float:
        return round((ev["timestamp"] - t0).total_seconds(), 3)

    steps: List[Dict[str, Any]] = []
    current: Optional[Dict[str, Any]] = None
    call: Optional[Dict[str, Any]] = None
    map_run = None
    for ev in events:
        kind, det = ev["type"], _details(ev)
        if kind.endswith("StateEntered") and kind != "ChoiceStateEntered":
            current = {"name": det.get("name"), "start": at(ev), "calls": []}
            steps.append(current)
        elif kind.endswith("StateExited") and current is not None and det.get("name") == current["name"]:
            current["end"] = at(ev)
        elif kind == "LambdaFunctionScheduled" and current is not None:
            call = {"start": at(ev)}
            current["calls"].append(call)
        elif kind in ("LambdaFunctionSucceeded", "LambdaFunctionFailed", "LambdaFunctionTimedOut") and call:
            call["end"] = at(ev)
            if kind != "LambdaFunctionSucceeded":
                call["error"] = det.get("error") or kind
            call = None
        elif kind == "MapRunStarted":
            map_run = det.get("mapRunArn")
    return {"steps": steps, "mapRun": map_run}


def export_execution(sfn, execution: Dict[str, Any]) -> Dict[str, Any]:
    arn = execution["executionArn"]
    desc = sfn.describe_execution(executionArn=arn)
    events = history(sfn, arn)
    t0 = events[0]["timestamp"]
    out = summarize_events(events, t0)
    map_arn = out.pop("mapRun")
    items = []
    if map_arn:
        children = []
        for page in sfn.get_paginator("list_executions").paginate(mapRunArn=map_arn):
            children.extend(page["executions"])
        for child in children:
            child_desc = sfn.describe_execution(executionArn=child["executionArn"])
            chunk = json.loads(child_desc["input"]).get("chunk_id")
            child_events = history(sfn, child["executionArn"])
            offset = round((child_events[0]["timestamp"] - t0).total_seconds(), 3)
            summary = summarize_events(child_events, child_events[0]["timestamp"])
            items.append({
                "chunk": chunk, "start": offset,
                "end": round((child["stopDate"] - t0).total_seconds(), 3) if child.get("stopDate") else None,
                "steps": summary["steps"],
            })
        items.sort(key=lambda i: i["chunk"] or "")
    result = json.loads(desc.get("output") or "{}")
    return {
        "started": desc["startDate"].isoformat(),
        "total": round((desc["stopDate"] - desc["startDate"]).total_seconds(), 3),
        "status": desc["status"],
        "prepared": result.get("preparedChunks"), "indexed": result.get("indexedChunks"),
        "steps": out["steps"], "items": items,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[1])
    parser.add_argument("--date", default="2026-10-02", help="dan unosa (YYYY-MM-DD)")
    args = parser.parse_args()

    import boto3
    sfn = boto3.Session(region_name=REGION).client("stepfunctions")
    machines = [m for m in sfn.list_state_machines()["stateMachines"] if "Ingestion" in m["name"]]
    if len(machines) != 1:
        sys.exit("ocekivan jedan state machine unosa, nadjeno {}".format(len(machines)))
    executions = []
    for page in sfn.get_paginator("list_executions").paginate(stateMachineArn=machines[0]["stateMachineArn"]):
        executions.extend(page["executions"])

    latest: Dict[str, Dict[str, Any]] = {}
    for ex in executions:
        if ex["status"] != "SUCCEEDED" or ex["startDate"].strftime("%Y-%m-%d") != args.date:
            continue
        key = json.loads(sfn.describe_execution(executionArn=ex["executionArn"])["input"])["key"]
        doc = document_id_from_key(key)
        if doc not in latest or ex["startDate"] > latest[doc]["startDate"]:
            latest[doc] = ex

    docs = {}
    for doc, ex in sorted(latest.items()):
        docs[doc] = export_execution(sfn, ex)
        d = docs[doc]
        rejected = sum(1 for s in d["steps"] for c in s["calls"] if c.get("error"))
        print("{:32s} {:6.1f} s  {}={}  odbijenih poziva: {}".format(
            doc, d["total"], d["prepared"], d["indexed"], rejected))
    if not docs:
        sys.exit("nema uspesnih izvrsavanja za {}".format(args.date))
    starts = [datetime.fromisoformat(d["started"]) for d in docs.values()]
    ends = [datetime.fromisoformat(d["started"]).timestamp() + d["total"] for d in docs.values()]
    span = round(max(ends) - min(s.timestamp() for s in starts), 1)

    os.makedirs(UI_DIR, exist_ok=True)
    path = os.path.join(UI_DIR, "tokovi.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"date": args.date, "span": span, "docs": docs}, f, ensure_ascii=False, separators=(",", ":"))
    print("{} dokumenata, ceo korpus za {} s -> {}".format(len(docs), span, os.path.relpath(path)))


if __name__ == "__main__":
    main()
