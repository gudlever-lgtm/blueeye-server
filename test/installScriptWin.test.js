'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { renderInstallPs1, renderUpdatePs1, winSecurityPrelude, renderUninstallPs1 } = require('../src/enroll/installScriptWin');

const SHA = 'a'.repeat(64);
const FP = Array.from({ length: 32 }, () => 'ab').join(':'); // valid 32-byte SHA-256

test('renderInstallPs1 embeds server URL, code, fingerprint and the source checksum', () => {
  const script = renderInstallPs1({
    serverUrl: 'https://blueeye.example.dk',
    code: 'CODE-123_abc',
    certFingerprint: 'ab:cd:' + 'ef'.repeat(30), // 32 bytes total = valid SHA-256
    sourceSha: SHA,
  });
  assert.match(script, /#Requires -Version 5\.1/);
  assert.match(script, /\$ServerUrl\s*=\s*'https:\/\/blueeye\.example\.dk'/);
  assert.match(script, /\$EnrollCode\s*=\s*'CODE-123_abc'/);
  assert.match(script, /\$CertFingerprint\s*=\s*'AB:CD:(EF:){29}EF'/); // normalised
  assert.match(script, new RegExp(`\\$SourceSha256\\s*=\\s*'${SHA}'`));
  assert.match(script, /enroll\/agent-source\.tgz/);
});

test('renderInstallPs1 uses PowerShell idioms, never the POSIX curl|sh one-liner', () => {
  const script = renderInstallPs1({ serverUrl: 'http://x', code: 'C', sourceSha: SHA });
  // The whole point: no `curl -sSL` and no `| sh` that PowerShell cannot run.
  assert.ok(!/curl -sSL/.test(script), 'must not tell PowerShell to run curl -sSL');
  assert.ok(!/\|\s*sh\b/.test(script), 'must not pipe to sh');
  // Downloads with Invoke-WebRequest and verifies with Get-FileHash.
  assert.match(script, /Invoke-WebRequest -UseBasicParsing/);
  assert.match(script, /Get-FileHash -Algorithm SHA256/);
  assert.match(script, /checksum mismatch/);
  // Honours the same dry-run inspection hook as the shell installer.
  assert.match(script, /BLUEEYE_DRY_RUN/);
});

test('renderInstallPs1 requires Node, extracts with tar, enrolls, and registers a scheduled task', () => {
  const script = renderInstallPs1({ serverUrl: 'http://x', code: 'C', sourceSha: SHA });
  assert.match(script, /Get-Command node/);
  assert.match(script, /nodejs\.org/); // clear guidance when Node is missing
  assert.match(script, /tar\.exe/);
  assert.match(script, /-xzf/);
  // npm runs via cmd.exe (cmd merges stderr) so an "npm notice" on stderr can't
  // trip $ErrorActionPreference='Stop' into a NativeCommandError on success.
  assert.match(script, /cmd \/c 'npm ci --omit=dev 2>&1'/);
  assert.match(script, /cmd \/c 'npm install --omit=dev 2>&1'/);
  assert.ok(!/& npm .*2>&1 \| Out-Null/.test(script), 'must not pipe npm stderr back into PowerShell');
  // Enrolls via the agent CLI, pinning token/config into a state dir.
  assert.match(script, /'enroll', '--code', \$EnrollCode, '--server', \$ServerUrl/);
  assert.match(script, /index\.js/);
  assert.match(script, /BLUEEYE_TOKEN_PATH/);
  // Auto-start: a Scheduled Task running as SYSTEM at boot, restart on failure.
  assert.match(script, /Register-ScheduledTask/);
  assert.match(script, /New-ScheduledTaskTrigger -AtStartup/);
  assert.match(script, /-UserId 'SYSTEM'/);
  assert.match(script, /RestartCount/);
});

test('renderInstallPs1 stops a running instance BEFORE replacing the code (so a re-run actually upgrades the running version)', () => {
  const script = renderInstallPs1({ serverUrl: 'http://x', code: 'C', sourceSha: SHA });
  // Must terminate the live agent first — otherwise the old-version process keeps
  // running (Scheduled Task ignores a second Start) and the dashboard never sees
  // the new version.
  assert.match(script, /Stop-ScheduledTask -TaskName \$ServiceName/);
  // ...and that stop has to happen before the extract, not after.
  const stopIdx = script.indexOf('Stop-ScheduledTask -TaskName $ServiceName');
  const extractIdx = script.indexOf('extracting agent source');
  assert.ok(stopIdx !== -1 && extractIdx !== -1 && stopIdx < extractIdx,
    'the running task must be stopped before the code is extracted');
});

test('renderInstallPs1 treats a stored token as success even when node exits non-zero', () => {
  const script = renderInstallPs1({ serverUrl: 'http://x', code: 'C', sourceSha: SHA });
  // Capture the enroll exit code, then decide by the RESULT (token present) rather
  // than the exit code — so an exit-time crash after a successful enroll doesn't
  // abort a working install.
  assert.match(script, /\$enrollExit = \$LASTEXITCODE/);
  assert.match(script, /Test-Path \$TokenPath/);
  assert.match(script, /treating enrollment as successful/);
  // A genuinely missing token is still a hard failure.
  assert.match(script, /no token was written/);
  // And "success" with no token written is rejected too (never register a dead agent).
  assert.match(script, /refusing to register a non-working agent/);
});

test('renderInstallPs1 prints the uninstall command up front, not only at the end', () => {
  const script = renderInstallPs1({ serverUrl: 'https://blueeye.example.dk', code: 'C', sourceSha: SHA });
  const lines = script.split('\n');
  const earlyIdx = lines.findIndex((l) => /to remove the agent at any time/.test(l));
  const downloadIdx = lines.findIndex((l) => /Get-AgentSource \$Tarball/.test(l));
  assert.ok(earlyIdx !== -1, 'must echo an uninstall hint');
  assert.ok(earlyIdx < downloadIdx, 'uninstall hint must come before the download line');
  assert.match(lines[earlyIdx], /uninstall\.ps1'' -OutFile/);
});

test('renderInstallPs1 makes the SYSTEM service observable — captures the agent log and shows it', () => {
  const script = renderInstallPs1({ serverUrl: 'http://x', code: 'C', sourceSha: SHA });
  // The launcher redirects the agent's stdout+stderr into agent.log (a SYSTEM
  // scheduled task has no console, so otherwise "not connected" has no indicator).
  assert.match(script, /agent\.log/);
  assert.match(script, /index\.js'\)"" >> ""\$AgentLog"" 2>&1/);
  // The installer shows the first log lines + how to tail it, so the operator can
  // see whether it actually connected.
  assert.match(script, /Get-Content \$AgentLog -Tail/);
  assert.match(script, /Get-Content '\$AgentLog' -Wait/);
  assert.match(script, /Get-ScheduledTaskInfo/);
});

test('renderInstallPs1 runs the agent connection self-test (doctor) at the end', () => {
  const script = renderInstallPs1({ serverUrl: 'http://x', code: 'C', sourceSha: SHA });
  assert.match(script, /index\.js'\) doctor/);
});

test('renderInstallPs1 Fail prints a clean message, not a WriteErrorException', () => {
  const script = renderInstallPs1({ serverUrl: 'http://x', code: 'C', sourceSha: SHA });
  assert.match(script, /\[Console\]::Error\.WriteLine\("\[blueeye\] ERROR: \$m"\); exit 1/);
  assert.ok(!/function Fail.*Write-Error/.test(script), 'Fail must not use Write-Error (throws WriteErrorException under Stop)');
});

test('renderInstallPs1 prints a runnable manual uninstall hint (backtick-escaped $false)', () => {
  const script = renderInstallPs1({ serverUrl: 'http://x', code: 'C', sourceSha: SHA });
  const line = script.split('\n').find((l) => /remove it:/.test(l));
  // Must be `$false (escaped) so Write-Host prints a literal $false, not "False".
  assert.match(line, /-Confirm:`\$false/);
  assert.ok(!/-Confirm:\$false(?!`)/.test(line.replace('`$false', '')), 'no un-escaped $false that would expand to False');
});

test('renderUninstallPs1 is a real Windows uninstaller, not a Linux one', () => {
  const script = renderUninstallPs1();
  assert.match(script, /#Requires -Version 5\.1/);
  assert.match(script, /Unregister-ScheduledTask -TaskName \$ServiceName -Confirm:\$false/);
  assert.match(script, /Remove-Item -Recurse -Force \$d/);
  // Must not be bash / point Windows at the Linux uninstaller.
  assert.ok(!/#!\/.*sh/.test(script));
  assert.ok(!/curl -sSL/.test(script));
  assert.ok(!/\| sudo sh/.test(script));
  assert.ok(!/systemctl|launchctl/.test(script));
});

test('renderUninstallPs1 frees in-use files: kills any BlueEye node, waits, retries removal', () => {
  const script = renderUninstallPs1();
  // Kill matches any agent node (service or a foreground doctor run), not just index.js.
  assert.match(script, /CommandLine -like '\*BlueEye\*'/);
  assert.match(script, /Start-Sleep/);
  assert.match(script, /for \(\$i = 0; \(\$i -lt 3\)/); // retry loop
  assert.match(script, /could not fully remove/); // clear message if something is still locked
});

test('renderInstallPs1 forces TLS 1.2 and pins a self-signed cert when a fingerprint is given', () => {
  const script = renderInstallPs1({ serverUrl: 'https://x', code: 'C', certFingerprint: FP, sourceSha: SHA });
  // TLS 1.2 (5.1 defaults to 1.0) — the 3072 bitmask.
  assert.match(script, /SecurityProtocol -bor 3072/);
  // Pins the leaf cert (SHA-256 of the DER) instead of disabling validation.
  assert.match(script, /ServerCertificateValidationCallback/);
  assert.match(script, /SHA256\]::Create\(\)\.ComputeHash\(\$cert\.GetRawCertData\(\)\)/);
  assert.ok(!/SkipCertificateCheck/.test(script), 'never blindly skips validation');
});

test('renderInstallPs1 forces TLS 1.2 but does NOT pin when no fingerprint is configured', () => {
  const script = renderInstallPs1({ serverUrl: 'https://x', code: 'C', certFingerprint: '', sourceSha: SHA });
  assert.match(script, /SecurityProtocol -bor 3072/);
  // With no fingerprint the pinning callback body is guarded off ($FpHex empty).
  assert.match(script, /if \(\$FpHex\)/);
});

test('renderInstallPs1 turns fetch failures into actionable indicators (cert vs unreachable)', () => {
  const script = renderInstallPs1({ serverUrl: 'https://x', code: 'C', certFingerprint: FP, sourceSha: SHA });
  assert.match(script, /Fetch-Or-Explain/);
  assert.match(script, /AGENT_CERT_FINGERPRINT/);       // self-signed guidance
  assert.match(script, /check DNS\/firewall/);          // unreachable-host guidance
  assert.match(script, /BLUEEYE_PUBLIC_URL/);           // bare-hostname guidance
});

test('winSecurityPrelude: single line, no double quotes, TLS always, pin only with a fingerprint', () => {
  const withFp = winSecurityPrelude(FP);
  assert.ok(!/\n/.test(withFp) && !/"/.test(withFp), 'safe to embed in powershell -Command "…"');
  assert.match(withFp, /SecurityProtocol -bor 3072/);
  assert.match(withFp, /ServerCertificateValidationCallback/);
  assert.match(withFp, new RegExp("'" + 'ab'.repeat(32) + "'")); // fingerprint hex, no separators
  const noFp = winSecurityPrelude('');
  assert.match(noFp, /SecurityProtocol -bor 3072/);
  assert.ok(!/ServerCertificateValidationCallback/.test(noFp));
});

test('renderInstallPs1 fails clearly when the server has no source published', () => {
  const script = renderInstallPs1({ serverUrl: 'http://x', code: 'C', sourceSha: '' });
  assert.match(script, /no agent source published/);
});

test('renderInstallPs1 single-quote-escapes injected values (no injection break-out)', () => {
  const script = renderInstallPs1({ serverUrl: "http://x'; rm -rf /", code: 'C', sourceSha: SHA });
  // The stray quote is doubled inside the single-quoted PS literal, not left raw.
  assert.match(script, /\$ServerUrl\s*=\s*'http:\/\/x''; rm -rf \/'/);
});

// ---- renderUpdatePs1 (the Windows "just update" one-liner) ------------------
// The dashboard's Update button hands this to an operator when a Windows agent is
// behind: it upgrades the agent that is already on the host and must never turn
// into a fresh installation (which would enroll a SECOND agent on the server).

test('renderUpdatePs1 carries no enrollment code and never enrolls', () => {
  const script = renderUpdatePs1({ serverUrl: 'https://blueeye.example.dk', sourceSha: SHA, agentVersion: '1.4.0' });
  assert.ok(!/\$EnrollCode/.test(script), 'must not embed an enrollment code');
  assert.ok(!/'enroll', '--code'/.test(script), 'must not run the agent enroll command');
  // The task normally already exists; it is only re-registered when missing, so an
  // update never rewrites a task the operator has tuned.
  assert.match(script, /\$task = Get-ScheduledTask -TaskName \$ServiceName[\s\S]*?if \(-not \$task\) \{[\s\S]*?Register-ScheduledTask/);
  assert.match(script, /\$ServerUrl\s*=\s*'https:\/\/blueeye\.example\.dk'/);
  assert.match(script, new RegExp(`\\$SourceSha256\\s*=\\s*'${SHA}'`));
  assert.match(script, /\$AgentVersion\s*=\s*'1\.4\.0'/);
  assert.match(script, /enroll\/update\.ps1' -OutFile/); // the command it documents
});

test('renderUpdatePs1 refuses to run where there is no installed, enrolled agent', () => {
  const script = renderUpdatePs1({ serverUrl: 'http://x', sourceSha: SHA });
  // No install dir -> stop (this script cannot install one).
  assert.match(script, /no BlueEye agent install was found/);
  assert.match(script, /only UPDATES an existing agent/);
  // Install dir but no token -> also stop: updating an unenrolled copy would
  // leave a host that never connects.
  assert.match(script, /no enrollment token was found/);
  assert.match(script, /Add agent/); // points at the real install path
  // Both checks come before anything is downloaded or changed.
  const tokenIdx = script.indexOf('no enrollment token was found');
  const downloadIdx = script.indexOf("Get-AgentSource $Tarball");
  assert.ok(tokenIdx !== -1 && downloadIdx !== -1 && tokenIdx < downloadIdx);
});

// The mismatch an operator actually hits: the script was generated before the
// server repackaged the agent source (a redeploy, a reload), so the checksum
// baked into it is old while the download is current. The script has to name the
// stale side instead of only reporting that the two disagree — and it asks for
// the bundle by checksum, so nothing in the path can answer with an older build.
test('the PowerShell scripts fetch the source by checksum and diagnose a mismatch', () => {
  for (const script of [
    renderInstallPs1({ serverUrl: 'http://x', code: 'C', sourceSha: SHA }),
    renderUpdatePs1({ serverUrl: 'http://x', sourceSha: SHA }),
  ]) {
    assert.match(script, /agent-source\.tgz\?sha=\$want/);
    assert.match(script, /enroll\/agent-source\.sha256/);
    assert.match(script, /this script is out of date/);
    assert.match(script, /not what the server says it serves/);
    // A server that has already repackaged answers 409 — that is not a network
    // failure and must not be reported as one.
    assert.match(script, /\(409\)/);
    assert.match(script, /repackaged the agent source since this script was generated/);
  }
});

test('renderUpdatePs1 keeps the agent identity: the state dir is never touched', () => {
  const script = renderUpdatePs1({ serverUrl: 'http://x', sourceSha: SHA });
  // Only the install dir is emptied — the token/config live in the state dir.
  assert.match(script, /Get-ChildItem -Path \$InstallDir -Force[\s\S]*?Remove-Item -Recurse -Force/);
  assert.ok(!/Remove-Item[^\n]*\$StateDir/.test(script), 'must never delete the state dir');
  assert.ok(!/Remove-Item[^\n]*\$TokenPath/.test(script), 'must never delete the token');
});

test('renderUpdatePs1 verifies the download, stops the agent, then restarts it', () => {
  const script = renderUpdatePs1({ serverUrl: 'http://x', sourceSha: SHA });
  assert.match(script, /Invoke-WebRequest -UseBasicParsing/);
  assert.match(script, /Get-FileHash -Algorithm SHA256/);
  // The download + checksum verification is Get-AgentSource (PS_COMMON); the
  // update passes its verb so the abort reads "refusing to update".
  assert.match(script, /Get-AgentSource \$Tarball 'update'/);
  assert.match(script, /refusing to \$verb/); // checksum mismatch aborts
  assert.match(script, /BLUEEYE_DRY_RUN/); // same inspection hook as the installer
  const stopIdx = script.indexOf('Stop-ScheduledTask -TaskName $ServiceName');
  const extractIdx = script.indexOf('extracting the new agent source');
  const startIdx = script.indexOf('Start-ScheduledTask -TaskName $ServiceName');
  assert.ok(stopIdx !== -1 && stopIdx < extractIdx, 'stop the running agent before replacing its code');
  assert.ok(startIdx !== -1 && extractIdx < startIdx, 'start it again once the new code is in place');
  // Dependencies are reinstalled through cmd so an npm notice on stderr can't
  // trip $ErrorActionPreference='Stop'.
  assert.match(script, /cmd \/c 'npm ci --omit=dev 2>&1'/);
});

test('renderUpdatePs1 preserves the launcher it is about to delete', () => {
  const script = renderUpdatePs1({ serverUrl: 'http://x', sourceSha: SHA });
  // run-agent.cmd lives in the install dir, which is wiped — back it up first and
  // restore it, so the scheduled task keeps the environment it was installed with.
  const backupIdx = script.indexOf('$launcherBackup = Join-Path $Tmp');
  const wipeIdx = script.indexOf('Get-ChildItem -Path $InstallDir -Force');
  assert.ok(backupIdx !== -1 && backupIdx < wipeIdx, 'the launcher must be copied out before the wipe');
  assert.match(script, /Copy-Item -Path \$launcherBackup -Destination \$launcher -Force/);
});

test('renderUpdatePs1 fails clearly when the server has no source published', () => {
  const script = renderUpdatePs1({ serverUrl: 'http://x', sourceSha: '' });
  assert.match(script, /no agent source published/);
});

test('renderUpdatePs1 uses PowerShell idioms and escapes injected values', () => {
  const script = renderUpdatePs1({ serverUrl: "http://x'; rm -rf /", sourceSha: SHA });
  assert.ok(!/curl -sSL/.test(script) && !/\|\s*sh\b/.test(script));
  assert.match(script, /\$ServerUrl\s*=\s*'http:\/\/x''; rm -rf \/'/);
});

// A JS-style `//` comment written inside the template literal ships verbatim
// into the .ps1, where `//` is a division operator: a customer's install died
// with "You must provide a value expression following the '/' operator" plus a
// cascade of unterminated-string/brace errors for the rest of the file.
// PowerShell comments start with '#'.
test('no generated PowerShell script contains a JS-style // comment line', () => {
  const scripts = {
    install: renderInstallPs1({ serverUrl: 'https://blueeye.example.dk', code: 'CODE', certFingerprint: FP, sourceSha: SHA, agentVersion: '1.2.3' }),
    installNoSource: renderInstallPs1({ serverUrl: 'https://blueeye.example.dk', code: 'CODE' }),
    update: renderUpdatePs1({ serverUrl: 'https://blueeye.example.dk', certFingerprint: FP, sourceSha: SHA, agentVersion: '1.2.3' }),
    uninstall: renderUninstallPs1(),
  };
  for (const [name, script] of Object.entries(scripts)) {
    const bad = script.split(/\r?\n/).filter((line) => /^\s*\/\//.test(line));
    assert.deepEqual(bad, [], `${name}.ps1 has // comment lines: ${JSON.stringify(bad)}`);
  }
});

// Windows PowerShell 5.1 reads a BOM-less .ps1 in the host's ANSI code page. A
// UTF-8 em-dash in the script then decodes as "â€”", and U+201D ("”") is a quote
// character to PowerShell — a customer hit exactly this: "Unexpected token 'set'
// in expression", "Missing closing ')'", on the Fetch-Or-Explain hint lines.
// Every generated script must therefore be pure ASCII.
test('the generated PowerShell scripts are pure ASCII (5.1 parses BOM-less files as ANSI)', () => {
  const scripts = {
    install: renderInstallPs1({ serverUrl: 'https://blueeye.example.dk', code: 'CODE', certFingerprint: FP, sourceSha: SHA, agentVersion: '1.2.3' }),
    installNoSource: renderInstallPs1({ serverUrl: 'https://blueeye.example.dk', code: 'CODE' }),
    update: renderUpdatePs1({ serverUrl: 'https://blueeye.example.dk', certFingerprint: FP, sourceSha: SHA, agentVersion: '1.2.3' }),
    updateNoSource: renderUpdatePs1({ serverUrl: 'https://blueeye.example.dk' }),
    uninstall: renderUninstallPs1(),
  };
  for (const [name, script] of Object.entries(scripts)) {
    const bad = script.match(/[^\x00-\x7f]/g);
    assert.equal(bad, null, `${name}.ps1 contains non-ASCII characters: ${JSON.stringify(bad)}`);
  }
  // The typographic-quote failure mode specifically: no smart quotes anywhere.
  assert.ok(!/[\u2018\u2019\u201c\u201d]/.test(scripts.install));
});

// A customer ran the installer from a plain (non-admin) PowerShell window: the
// agent enrolled - consuming the one-time code - and only THEN hit
// "Register-ScheduledTask: Access is denied", followed by a cascading
// "Start-ScheduledTask: cannot find the file". The ScheduledTasks cmdlets are a
// CDXML module with their own $ErrorActionPreference, so the script-level 'Stop'
// never reached them. Both must be handled: check elevation before anything
// irreversible, and make a failed registration terminate with a clear message.
test('renderInstallPs1 refuses a non-elevated session BEFORE enrolling, with the retry command', () => {
  const script = renderInstallPs1({ serverUrl: 'https://s.example', code: 'CODE', sourceSha: SHA });
  assert.match(script, /function Assert-Elevated/);
  assert.match(script, /WindowsBuiltInRole\]::Administrator/);
  const check = script.indexOf("Assert-Elevated '");
  assert.ok(check > 0, 'calls Assert-Elevated');
  assert.ok(check < script.indexOf("Get-AgentSource $Tarball"), 'elevation is checked before the download');
  assert.ok(check < script.indexOf('$enrollArgs'), 'elevation is checked before enrollment consumes the code');
  const call = script.split('\n').find((l) => l.startsWith('Assert-Elevated '));
  assert.match(call, /install\.ps1/, 'the retry hint is the install one-liner');
  assert.match(script, /Run as administrator/);
});

test('renderInstallPs1 makes a denied task registration fail loudly (explicit -ErrorAction Stop, CDXML module)', () => {
  const script = renderInstallPs1({ serverUrl: 'https://s.example', code: 'CODE', sourceSha: SHA });
  const reg = script.split('\n').find((l) => /Register-ScheduledTask -TaskName/.test(l));
  assert.match(reg, /-ErrorAction Stop/);
  const start = script.split('\n').find((l) => /^\s*Start-ScheduledTask -TaskName \$ServiceName/.test(l));
  assert.match(start, /-ErrorAction Stop/);
  assert.match(script, /could not register\/start scheduled task/);
  // "Access is denied" gets its own diagnosis (elevation state + Task Scheduler service).
  assert.match(script, /Access is denied/);
  assert.match(script, /Get-Service -Name Schedule/);
  // The recovery hint: the token is already stored, so an elevated re-run skips enrollment.
  assert.match(script, /enrollment is skipped when the token already exists/);
});

test('renderUpdatePs1 and renderUninstallPs1 refuse a non-elevated session too', () => {
  const upd = renderUpdatePs1({ serverUrl: 'https://s.example', sourceSha: SHA });
  const call = upd.split('\n').find((l) => l.startsWith('Assert-Elevated '));
  assert.ok(call, 'update calls Assert-Elevated');
  assert.match(call, /update\.ps1/);
  assert.ok(upd.indexOf("Assert-Elevated '") < upd.indexOf("Get-AgentSource $Tarball"));
  for (const l of upd.split('\n').filter((x) => /(Register|Start)-ScheduledTask -TaskName/.test(x))) {
    assert.match(l, /-ErrorAction Stop/, l);
  }
  const uni = renderUninstallPs1();
  assert.match(uni, /WindowsBuiltInRole\]::Administrator/);
  assert.ok(uni.indexOf('Administrator') < uni.indexOf('Unregister-ScheduledTask'), 'uninstall checks elevation before removing anything');
  assert.match(uni, /exit 1/);
});

// ---------------------------------------------------------------------------
// The SIGNED release path on Windows.
//
// Windows pinned NO release key at all before this: BLUEEYE_RELEASE_PUBLIC_KEY
// appeared nowhere in the installer, so a Windows agent had nothing to verify a
// release against and its update rested entirely on a checksum fetched in a
// SECOND request — which is what a cache or an inspecting proxy answers on its
// own, producing "checksum mismatch" for bytes the server never altered.
//
// There is no PowerShell in CI, so the shell installer's end-to-end run has no
// equivalent here. What IS checked end to end is the part that decides whether
// code is authentic: the verifier embedded in the generated script is extracted
// and run against a real Ed25519 signature.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { NODE_VERIFIER_JS } = require('../src/enroll/releaseVerify');
const { canonicalize } = require('../src/lib/canonicalize');

const render = { install: renderInstallPs1, update: renderUpdatePs1 };

// The verifier as it actually ships: pulled back out of the here-string in the
// generated PowerShell, not read from the module it came from.
function verifierFromScript(script) {
  const m = script.match(/\$verifierJs = @'\n([\s\S]*?)\n'@/);
  assert.ok(m, 'the verifier here-string is not in the generated script');
  return m[1];
}

for (const [name, fn] of Object.entries(render)) {
  test(`${name}: the signed release is tried before the source bundle`, () => {
    const script = fn({ serverUrl: 'https://s.example', code: 'C', sourceSha: SHA, agentVersion: '0.43.0' });
    assert.match(script, /function Get-AgentRelease/);
    const rel = script.indexOf('Get-AgentRelease $Tarball');
    const src = script.indexOf("Get-AgentSource $Tarball");
    assert.ok(rel > 0 && src > rel, 'the source bundle is not the fallback');
    assert.match(script, /no signed release published on this server/);
  });

  test(`${name}: a release that fails verification aborts instead of falling back`, () => {
    const script = fn({ serverUrl: 'https://s.example', code: 'C', sourceSha: SHA });
    // Falling back would let anyone who can break the signature downgrade the
    // install to the path that has no signature at all.
    assert.match(script, /did NOT pass signature verification/);
    assert.match(script, /does not match its own signed manifest/);
    assert.match(script, /altered or cached/);
  });

  test(`${name}: the verifier it ships is the reviewed one, byte for byte`, () => {
    const script = fn({ serverUrl: 'https://s.example', code: 'C', sourceSha: SHA });
    assert.equal(verifierFromScript(script), NODE_VERIFIER_JS.trimEnd(),
      'the embedded verifier drifted from src/enroll/releaseVerify.js');
  });

  test(`${name}: that embedded verifier really verifies, and really refuses`, () => {
    const script = fn({ serverUrl: 'https://s.example', code: 'C', sourceSha: SHA });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blueeye-psverify-'));
    const vjs = path.join(dir, 'verify.js');
    fs.writeFileSync(vjs, verifierFromScript(script));

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const manifest = { version: '0.43.0', sha256: 'b'.repeat(64), size: 7, created_at: '2026-09-25T10:00:00.000Z' };
    const canonical = Buffer.from(canonicalize(manifest), 'utf8');
    const mf = path.join(dir, 'm.bin'); fs.writeFileSync(mf, canonical);
    const kf = path.join(dir, 'k.pem'); fs.writeFileSync(kf, publicKey.export({ type: 'spki', format: 'pem' }));
    const sf = path.join(dir, 's.txt');

    const run = () => {
      try { execFileSync(process.execPath, [vjs, mf, sf, kf], { stdio: 'ignore' }); return 0; }
      catch (err) { return err.status; }
    };

    fs.writeFileSync(sf, crypto.sign(null, canonical, privateKey).toString('base64'));
    assert.equal(run(), 0, 'a good signature was not accepted');

    const other = crypto.generateKeyPairSync('ed25519').privateKey;
    fs.writeFileSync(sf, crypto.sign(null, canonical, other).toString('base64'));
    assert.equal(run(), 1, 'a signature from the wrong key was accepted');

    // Exit 2 is "could not even attempt" — the caller must not read it as a
    // refusal, nor as a pass.
    fs.writeFileSync(kf, 'not a key at all');
    assert.equal(run(), 2);
  });
}

test('install pins the release key so later updates verify against THIS host', () => {
  const script = renderInstallPs1({ serverUrl: 'https://s.example', code: 'C', sourceSha: SHA });
  assert.match(script, /function Save-ReleaseKey/);
  assert.match(script, /release-key\.pem/);
  assert.match(script, /already pinned on this host - keeping it/,
    'a re-install must not silently re-anchor the host to a different key');
  assert.match(script, /trust-on-first-use/, 'taking the key from the server must say so');
});

test('BLUEEYE_REQUIRE_SIGNED_INSTALL turns an unverifiable release into a refusal', () => {
  for (const fn of Object.values(render)) {
    const script = fn({ serverUrl: 'https://s.example', code: 'C', sourceSha: SHA });
    assert.match(script, /BLUEEYE_REQUIRE_SIGNED_INSTALL/);
  }
});

// ---- The Windows agent stops needing this script -----------------------------
// The installer registers a Scheduled Task, and a task can be ended and re-run.
// It was nevertheless tagged BLUEEYE_RUNTIME=unmanaged, so every Windows agent
// reported itself as supervised by nothing, declined the one-click update, and
// could only be moved by downloading and running update.ps1 — outside the signed,
// command-authenticated channel that already existed for systemd.

test('the installer tells the agent it is supervised by the task it just registered', () => {
  const script = renderInstallPs1({ serverUrl: 'https://x.test', code: 'C', sourceSha: SHA });
  assert.match(script, /set "BLUEEYE_RUNTIME=scheduled-task"/);
  assert.ok(!/BLUEEYE_RUNTIME=unmanaged/.test(script),
    'a registered Scheduled Task IS a supervisor; saying otherwise is what cost the fleet its update channel');
  // ...and it is the same task the value names.
  assert.match(script, /Register-ScheduledTask -TaskName \$ServiceName/);
});

test('the updater rewrites the runtime line in the launcher it preserves', () => {
  // Without this the fix never reaches a host already in the field: the update
  // restores the original launcher verbatim, BLUEEYE_RUNTIME=unmanaged and all,
  // so the agent keeps declining one-click updates and this script stays the only
  // way to move it — forever.
  const script = renderUpdatePs1({ serverUrl: 'https://x.test', sourceSha: SHA });
  const restoreIdx = script.indexOf('Copy-Item -Path $launcherBackup -Destination $launcher -Force');
  const rewriteIdx = script.indexOf("'set \"BLUEEYE_RUNTIME=scheduled-task\"'");
  assert.ok(restoreIdx !== -1, 'the launcher is still preserved');
  assert.ok(rewriteIdx > restoreIdx, 'and the runtime line is rewritten AFTER it is restored');
  // The regex must survive the template literal it is built in: a single
  // backslash there would have been eaten, leaving /^s*set.../ which matches
  // nothing a launcher contains.
  assert.ok(script.includes('\\s*set\\s+"?BLUEEYE_RUNTIME='),
    'the runtime-line pattern kept its backslashes through the template literal');
});

test('the updater leaves the rest of a preserved launcher alone', () => {
  const script = renderUpdatePs1({ serverUrl: 'https://x.test', sourceSha: SHA });
  // Everything else in that file is the host's own configuration — server URL,
  // certificate pin, paths — and an operator may have tuned it. Only lines that
  // set BLUEEYE_RUNTIME are replaced; every other line passes through.
  assert.match(script, /\} else \{ \$_ \}/);
  assert.ok(!/Set-Content -Path \$launcher -Value \$launcherLines[\s\S]*Copy-Item -Path \$launcherBackup/.test(script),
    'the standard launcher is only written when there was none to preserve');
});

test('a launcher with no runtime line at all gets one, before the cd', () => {
  // Hand-rolled and very old launchers have no BLUEEYE_RUNTIME line. Appending
  // after the `cd` would still work, but the generated file sets every variable
  // before it, and a launcher that reads like the generated one is one an
  // operator can diff against.
  const script = renderUpdatePs1({ serverUrl: 'https://x.test', sourceSha: SHA });
  assert.ok(script.includes('\\s*cd /d '), 'it anchors on the cd every generated launcher has');
  assert.match(script, /\$out\.Add\('set "BLUEEYE_RUNTIME=scheduled-task"'\)/);
});

test('the update script stays pure ASCII after the rewrite block', () => {
  // PowerShell 5.1 reads a BOM-less .ps1 in the host code page; the bodies are
  // kept ASCII so an em-dash cannot turn into a quote that breaks the parse.
  const script = renderUpdatePs1({ serverUrl: 'https://x.test', sourceSha: SHA });
  const bad = [...script].filter((c) => c.charCodeAt(0) > 127);
  assert.deepEqual(bad, [], `non-ASCII in the generated script: ${JSON.stringify(bad.join(''))}`);
});

// ---- where an existing agent lives ------------------------------------------
// The scheduled task names the launcher that runs; the launcher names the token
// and the log. A host with a second, stale copy at the default path must have
// the RUNNING one updated or removed, not whichever sits at the default.
for (const [name, render] of [
  ['renderUpdatePs1', () => renderUpdatePs1({ serverUrl: 'http://x', sourceSha: SHA })],
  ['renderUninstallPs1', () => renderUninstallPs1()],
]) {
  test(`${name} takes the install dir from the scheduled task before the default path`, () => {
    const script = render();
    const task = script.indexOf('(Get-ScheduledTask -TaskName $ServiceName -ErrorAction SilentlyContinue).Actions');
    const assign = script.indexOf('$InstallDir = if ($env:BLUEEYE_INSTALL_DIR)');
    assert.ok(task > 0 && assign > task, 'the task is read before $InstallDir is decided');
    // env override, then the task, then the default — for all three dirs.
    assert.match(script, /\$InstallDir = if \(\$env:BLUEEYE_INSTALL_DIR\) \{[^}]+\} elseif \(\$FromTask\.Install\) \{ \$FromTask\.Install \} else \{ Join-Path \$env:ProgramData 'BlueEye\\agent' \}/);
    assert.match(script, /\$StateDir\s+= if \(\$env:BLUEEYE_STATE_DIR\)\s+\{[^}]+\}\s+elseif \(\$FromTask\.State\)/);
    assert.match(script, /\$LogDir\s+= if \(\$env:BLUEEYE_LOG_DIR\)\s+\{[^}]+\}\s+elseif \(\$FromTask\.Log\)/);
    // The token and log dirs come from the launcher's own lines.
    assert.match(script, /BLUEEYE_TOKEN_PATH=\(\[\^"\]\+\)/);
    assert.match(script, /BLUEEYE_ACTION_LOG=\(\[\^"\]\+\)/);
    // The task is read before anything unregisters it.
    const unregister = script.indexOf('Unregister-ScheduledTask');
    assert.ok(unregister === -1 || unregister > task);
  });
}

test('renderInstallPs1 does not follow an existing task: a fresh install goes to the default path', () => {
  const script = renderInstallPs1({ serverUrl: 'http://x', code: 'ABC', sourceSha: SHA });
  assert.ok(!script.includes('$FromTask'));
});

// ---- a damaged download ------------------------------------------------------
test('a release that does not match its manifest is downloaded again, never installed', () => {
  const script = renderUpdatePs1({ serverUrl: 'http://x', sourceSha: SHA });
  assert.match(script, /for \(\$try = 1; \$try -le \$attempts; \$try\+\+\)/);
  // The only way out of the loop with a release is a matching hash.
  assert.match(script, /if \(\$actual -eq \$want\) \{ break \}/);
  // A miss reports both byte counts, and the last one still refuses.
  assert.match(script, /manifest says \$want \(\$wantBytes bytes\), got \$actual \(\$gotBytes bytes\)/);
  assert.match(script, /does not match its own signed manifest after \$attempts downloads/);
});

test('the launcher text does not overwrite the version the update reports', () => {
  // PowerShell variable names are case-insensitive: $before and $Before are one
  // variable, and "updated from v<the whole launcher> to v0.50.3" was the result.
  const script = renderUpdatePs1({ serverUrl: 'http://x', sourceSha: SHA });
  const names = script.match(/\$before\b/gi) || [];
  assert.ok(names.length > 0 && names.every((n) => n === '$Before'), `mixed-case uses: ${[...new Set(names)]}`);
});
