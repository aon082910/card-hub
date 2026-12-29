# aon-signin (vendored)

Copy of the Node module from the private repo `AllorNothingHQ/aon-signin`, AoN Sign-In Spec 2.1.0
(tag `v2.1.0`, commit `b038548`). Files: `node/*.js` (with `sso.js`, `seal.js` and `sso.test.js`), `node/package.json` and
`conformance/cases.json` (as `testdata/cases.json`).

On top of the tag: commit `a1d5dda` (`originAllowed` in `net.js` and its test), which becomes `v2.1.1`.

The only other change is the two-line header comment at the top of each `.js` file.
Do not edit the code here. Fix it in aon-signin, then copy the module and `cases.json` in again
together (the tests fail on a `cases.json` from another version).

`package.json` stays: its `"type": "module"` makes these files ESM inside the CommonJS server.
The server loads it with `require()` (Node 22.12 or newer). The dependencies (`@node-rs/argon2`,
`bcryptjs`) are in `server/package.json`.
