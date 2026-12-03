"""Profile #64's fixture using disposable source copies. Requires Python 3 and Node 24."""
import json
import shutil
import subprocess
import tempfile
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
FIXTURE = "profile-mixed-spot.ts"


def insert_before(source, anchor, lines):
    if source.count(anchor) != 1:
        raise ValueError(f"Expected exactly one measurement boundary: {anchor}")
    return source.replace(anchor, lines + "\n" + anchor)


def prepare(root, measured):
    shutil.copytree(BACKEND / "src", root / "src")
    scripts = root / "scripts"
    scripts.mkdir()
    fixture = scripts / FIXTURE
    shutil.copyfile(BACKEND / "scripts" / FIXTURE, fixture)
    shutil.copyfile(BACKEND / "package.json", root / "package.json")
    if not measured:
        return
    settlement = root / "src/exchange/spot-settlement.ts"
    source = settlement.read_text()
    # The single worker is synchronous. Marks are overwritten by each placement.
    boundaries = [
        ("    const book = this.matchingOrders(", "readStart"),
        ("    const byId = new Map(", "planStart"),
        ("    const transfers: Transfer[] = [];", "prepStart"),
        ("      this.ledger.postBatch(`command:${id}`, transfers);", "writeStart"),
    ]
    for anchor, name in boundaries:
        source = insert_before(source, anchor, f"    globalThis.{name} = performance.now();")
    settlement.write_text(source)
    source = fixture.read_text()
    source = insert_before(source, "    const settlement: number[]", """    const parts = {
      intake: [], readOrders: [], plan: [], prepareTransfers: [], writeThroughCommit: []
    };""")
    source = insert_before(source, "      const commandStart =", "      globalThis.writeStart = NaN;")
    source = insert_before(source, "      enqueue.push(", """      const { readStart, planStart, prepStart, writeStart } = globalThis;
      assert.ok(queued <= readStart && readStart <= planStart && planStart <= prepStart &&
        prepStart <= writeStart && writeStart <= settled);
      parts.intake.push(readStart - queued);
      parts.readOrders.push(planStart - readStart);
      parts.plan.push(prepStart - planStart);
      parts.prepareTransfers.push(writeStart - prepStart);
      parts.writeThroughCommit.push(settled - writeStart);""")
    source = insert_before(source, "      durableEnqueue:", """      phases: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, summarize(v)])),""")
    fixture.write_text(source)


def main():
    with tempfile.TemporaryDirectory(prefix="spot-internal-profile-") as tmp:
        root = Path(tmp)
        for mode in ("baseline", "measured"):
            prepare(root / mode, mode == "measured")
        for pair in range(3):
            for depth in (1000, 3000):
                for mode in (("baseline", "measured") if pair % 2 == 0 else ("measured", "baseline")):
                    output = subprocess.check_output(
                        ["node", str(root / mode / "scripts" / FIXTURE), str(depth)], text=True)
                    print(json.dumps({"pair": pair + 1, "mode": mode, **json.loads(output)}), flush=True)


if __name__ == "__main__":
    main()
