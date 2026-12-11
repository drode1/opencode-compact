// Manual probe against a running OpenCode (`npm run probe:live`); not part of `npm run check`.
// Checks the server contract `compact` relies on: a queued compaction is admitted per session,
// can be cancelled before delivery and does not leak into a child session's inbox.
// It does not verify a completed compaction or model visibility. The two synthetic sessions it creates stay in OpenCode.
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const cli = process.env.OPENCODE_CLI ?? "/Applications/OpenCode (Rune).app/Contents/Resources/opencode-cli";

function api(method: string, path: string, body?: object): any {
  const args = ["api", method, path];
  if (body) args.push("--data", JSON.stringify(body));
  const result = spawnSync(cli, args, { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${method} ${path}: ${result.stderr}`);
  return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
}

const main = api("POST", "/api/session", { title: "Synthetic compact contract probe" }).data.id;
const child = api("POST", "/api/session", { parentID: main, title: "Synthetic compact child probe" }).data.id;
assert.notEqual(main, child);

let mainItem: any;
let childItem: any;
try {
  mainItem = api("POST", `/api/session/${main}/compact`, { delivery: "queue" }).data;
  childItem = api("POST", `/api/session/${child}/compact`, { delivery: "queue" }).data;
  assert.equal(mainItem.sessionID, main);
  assert.equal(childItem.sessionID, child);
  assert.notEqual(mainItem.id, childItem.id);
  assert.deepEqual(api("GET", `/api/session/${main}/inbox`).data.map((item: any) => item.id), [mainItem.id]);
  assert.deepEqual(api("GET", `/api/session/${child}/inbox`).data.map((item: any) => item.id), [childItem.id]);
  api("DELETE", `/api/session/${main}/inbox/${mainItem.id}`);
  assert.deepEqual(api("GET", `/api/session/${main}/inbox`).data, []);
  assert.deepEqual(api("GET", `/api/session/${child}/inbox`).data.map((item: any) => item.id), [childItem.id]);
} finally {
  if (mainItem) api("DELETE", `/api/session/${main}/inbox/${mainItem.id}`);
  if (childItem) api("DELETE", `/api/session/${child}/inbox/${childItem.id}`);
}
assert.deepEqual(api("GET", `/api/session/${child}/inbox`).data, []);
console.log("PASS: queued compaction admission, pre-delivery cancellation and inbox isolation");
console.log("NOT VERIFIED: completed compaction, summary, model metadata, tool continuation or cancellation in progress");
