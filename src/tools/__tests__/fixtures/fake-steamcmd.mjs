// A stand-in for steamcmd in tests (#60). Run with `node fake-steamcmd.mjs <args>`;
// FAKE_STEAMCMD_MODE picks the transcript. Prior art: Slap-Boxing's
// tests/test_deploy_gates.sh.
const mode = process.env.FAKE_STEAMCMD_MODE ?? "success";
const args = process.argv.slice(2).join(" ");
const out = (s) => process.stdout.write(`${s}\n`);

out("Redirecting stderr to 'logs/stderr.txt'");
out(`Args: ${args}`);
out("Logging in user 'builder' to Steam Public...OK");

switch (mode) {
  case "success":
    out("Building depot 481...");
    out("Successfully finished depot 481 build (manifest 7744112233445566778)");
    out("Successfully finished AppID 480 build (BuildID 12345678).");
    process.exit(0);
  case "error-exit-0":
    out("ERROR! Failed to commit build for AppID 480 : Failure");
    process.exit(0);
  case "no-buildid":
    out("App build finished.");
    process.exit(0);
  case "wrong-branch":
    out("ERROR! Failed to commit build for AppID 480 : Failed to commit");
    process.exit(5);
  case "login":
    out("Cached credentials not found.");
    out("password: ");
    process.exit(5);
  default:
    process.exit(9);
}
