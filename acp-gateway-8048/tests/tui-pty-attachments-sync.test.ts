import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractStructuredCliLogErrors,
  prepareWorkspaceControlFiles,
  probeAgyCapabilities,
  clearTuiBinaryCachesForTest,
} from '../src/tui/isolation';
import {
  PASTE_LINES,
  TuiPtyProcess,
  VtScreen,
  WIN32_INPUT_BLOCK,
  attachmentPaste,
  attachmentPastes,
  pastedPaths,
  win32KeyEvent,
  type TuiPtyOptions,
} from '../src/tui/pty';

function parseWin32Records(encoded: string): Array<{
  raw: string;
  offset: number;
  end: number;
  vk: string;
  sc: string;
  uc: string;
  kd: string;
  cs: string;
  rc: string;
}> {
  const re = /\x1b\[(\d+);(\d+);(\d+);(\d+);(\d+);(\d+)_/g;
  const records: Array<{
    raw: string;
    offset: number;
    end: number;
    vk: string;
    sc: string;
    uc: string;
    kd: string;
    cs: string;
    rc: string;
  }> = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(encoded)) !== null) {
    expect(match.index).toBe(cursor);
    records.push({
      raw: match[0],
      offset: match.index,
      end: match.index + match[0].length,
      vk: match[1]!,
      sc: match[2]!,
      uc: match[3]!,
      kd: match[4]!,
      cs: match[5]!,
      rc: match[6]!,
    });
    cursor += match[0].length;
  }
  expect(cursor).toBe(encoded.length);
  return records;
}

function decodeWin32Records(encoded: string): string {
  return String.fromCharCode(...parseWin32Records(encoded).map((r) => Number(r.uc)));
}

function fakePty(
  onWrite?: (chunk: string, show: (screen: string) => void) => void,
  initial = '? for shortcuts',
) {
  const writes: string[] = [];
  let feed!: (s: string) => void;
  let resolveExit!: (code: number | null) => void;
  const exited = new Promise<number | null>((resolve) => {
    resolveExit = resolve;
  });
  const show = (s: string) => feed('\x1b[2J\x1b[H' + s);
  const term = {
    write(chunk: string) {
      writes.push(chunk);
      onWrite?.(chunk, show);
    },
    close() {},
  };
  const opts: TuiPtyOptions = { agyBin: 'never-spawn', cwd: '.', env: {} };
  const pty = new TuiPtyProcess(opts, (_argv, { terminal }) => {
    feed = (s) => terminal.data(term, new TextEncoder().encode(s));
    return {
      terminal: term,
      exited,
      kill() {
        resolveExit(0);
      },
    };
  });
  show(initial);
  return { pty, writes, show };
}

describe('Win32 attachment pasting (#1967, #2002, #2072)', () => {
  test('pastedPaths quotes appropriately on win32 and posix', () => {
    expect(
      pastedPaths(['C:\\Users\\demo\\a.png', 'C:\\Users\\my folder\\b.png', "C:\\O'Brien\\c.png"], 'win32'),
    ).toBe('C:\\Users\\demo\\a.png\n"C:\\Users\\my folder\\b.png"\n"C:\\O\'Brien\\c.png"');

    expect(
      pastedPaths(['/tmp/a.png', '/tmp/my folder/b.png', "/tmp/it's.png"], 'linux'),
    ).toBe("/tmp/a.png\n'/tmp/my folder/b.png'\n'/tmp/it'\\''s.png'");
  });

  test('encodes Chinese, Unicode, surrogate pairs, and long Windows paths as Win32 key events', () => {
    const files = [
      'C:\\Users\\岳岳\\图片\\测试 截图.png',
      'C:\\Users\\岳岳\\𠮷野家\\🔥表情_' + 'a'.repeat(240) + '.png',
    ];
    const encoded = attachmentPaste(files, 'win32');
    const records = parseWin32Records(encoded);
    expect(records.length).toBeGreaterThan(280);
    for (const r of records) {
      expect(Number(r.vk)).toBe(0);
      expect(Number(r.sc)).toBe(0);
      expect(Number(r.kd)).toBe(1);
      expect(Number(r.cs)).toBe(0);
      expect(Number(r.rc)).toBe(1);
      expect(r.uc).toBe(String(Number(r.uc)));
    }
    const expectedPlain = `\x1b[200~${pastedPaths(files, 'win32')}\x1b[201~`;
    expect(decodeWin32Records(encoded)).toBe(expectedPlain);
  });

  test('aligns every Win32 input-mode record within 256-byte blocks without padding Uc or the last record', () => {
    const files = Array.from({ length: PASTE_LINES }, (_, i) => `C:\\Users\\Admin\\AppData\\Local\\Temp\\image-${i + 1}-${'x'.repeat(60)}.png`);
    const encoded = attachmentPaste(files, 'win32');
    const records = parseWin32Records(encoded);
    expect(records.length).toBeGreaterThan(1000);

    let sawPaddedBoundary = false;
    for (let i = 0; i < records.length; i++) {
      const r = records[i]!;
      const startBlock = Math.floor(r.offset / WIN32_INPUT_BLOCK);
      const endBlock = Math.floor((r.end - 1) / WIN32_INPUT_BLOCK);
      expect(startBlock).toBe(endBlock);
      expect(r.uc).toBe(String(Number(r.uc)));
      if (r.raw !== win32KeyEvent(Number(r.uc))) {
        sawPaddedBoundary = true;
        expect(i).toBeLessThan(records.length - 1);
        expect(r.end % WIN32_INPUT_BLOCK).toBe(0);
      }
    }
    expect(sawPaddedBoundary).toBe(true);
    const last = records[records.length - 1]!;
    expect(last.raw).toBe(win32KeyEvent(Number(last.uc)));
  });

  test('non-Windows attachmentPaste keeps normal bracketed paste without Win32 key events', () => {
    const files = ['/tmp/测试 1.png', '/tmp/𠮷.png'];
    const encoded = attachmentPaste(files, 'linux');
    expect(encoded).toBe(`\x1b[200~${pastedPaths(files, 'linux')}\x1b[201~`);
    expect(encoded).not.toContain(';1;0;1_');
  });

  test('21+ attachments are split into batches of at most 20 and wait for attachedMediaCount per batch', async () => {
    const files25 = Array.from({ length: 25 }, (_, i) => `C:\\img\\pic-${i + 1}.png`);
    expect(attachmentPastes(files25, 'win32')).toHaveLength(2);
    expect(attachmentPastes(files25, 'linux')).toHaveLength(2);

    const winPty = fakePty((chunk, show) => {
      if (chunk.includes(';1;0;1_')) {
        const plain = decodeWin32Records(chunk);
        const count = plain.slice('\x1b[200~'.length, -'\x1b[201~'.length).split('\n').length;
        const current = winPty.pty.screen.attachedMediaCount();
        show(`📎 ${current + count} media attached\r\n? for shortcuts`);
      }
    });
    try {
      await winPty.pty.pasteAndSubmit('describe all 25', files25, 2_000, undefined, 'win32');
      expect(winPty.writes).toHaveLength(4);
      expect(winPty.writes[0]).toBe(attachmentPaste(files25.slice(0, 20), 'win32'));
      expect(winPty.writes[1]).toBe(attachmentPaste(files25.slice(20), 'win32'));
      expect(winPty.writes[2]).toBe('\x1b[200~describe all 25\x1b[201~');
      expect(winPty.writes[3]).toBe('\r');
      expect(winPty.pty.screen.attachedMediaCount()).toBe(25);
    } finally {
      await winPty.pty.dispose();
    }

    const linuxFiles21 = Array.from({ length: 21 }, (_, i) => `/tmp/pic-${i + 1}.png`);
    const linuxPty = fakePty((chunk, show) => {
      if (chunk.startsWith('\x1b[200~') && chunk.includes('/tmp/pic-')) {
        const count = chunk.slice('\x1b[200~'.length, -'\x1b[201~'.length).split('\n').length;
        const current = linuxPty.pty.screen.attachedMediaCount();
        show(`📎 ${current + count} media attached\r\n? for shortcuts`);
      }
    });
    try {
      await linuxPty.pty.pasteAndSubmit('describe 21', linuxFiles21, 2_000, undefined, 'linux');
      expect(linuxPty.writes).toHaveLength(4);
      expect(linuxPty.writes[0]).toBe(attachmentPaste(linuxFiles21.slice(0, 20), 'linux'));
      expect(linuxPty.writes[1]).toBe(attachmentPaste(linuxFiles21.slice(20), 'linux'));
      expect(linuxPty.writes[2]).toBe('\x1b[200~describe 21\x1b[201~');
      expect(linuxPty.writes[3]).toBe('\r');
    } finally {
      await linuxPty.pty.dispose();
    }
  });
});

describe('Error banner extraction, Error ID preservation, and survey stripping (#2084, #2093, #2171)', () => {
  test('preserves Error ID and appeal/retry lines while stripping upstream survey', () => {
    const screen = new VtScreen(140, 30);
    const show = (s: string) => screen.feed('\x1b[2J\x1b[H' + s);

    show([
      '⚠ PERMISSION_DENIED (code 403): This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.',
      'Submit Appeal: https://antigravity.google.com/appeal',
      '',
      'Error ID: 39886947-5706-4b4f-8470-102255a4e128-1',
      "How's the CLI experience so far? Help us improve:",
      '[1] Good [2] Fine [3] Bad [0] Skip',
      '────────────────────',
      '? for shortcuts',
    ].join('\r\n'));

    const snippet = screen.extractActionableWarningSnippet();
    expect(snippet).not.toBeNull();
    expect(snippet).toContain('Terms of Service');
    expect(snippet).toContain('Submit Appeal: https://antigravity.google.com/appeal');
    expect(snippet).toContain('Error ID: 39886947-5706-4b4f-8470-102255a4e128-1');
    expect(snippet).not.toContain('CLI experience');
    expect(snippet).not.toContain('[1] Good');

    show([
      '⚠ agent executor error: generating and executing: A response attempt was blocked by content safety filters: violates policy.',
      'Output retries exhausted after 4 attempts',
      'Error ID: 11223344-aaaa-bbbb-cccc-001122334455-1',
      'How is agy doing?',
      '1: Bad  2: Fine  3: Good  0: Skip',
      'Unrelated trailing text that should not leak',
    ].join('\r\n'));

    const safety = screen.extractActionableWarningSnippet();
    expect(safety).toContain('blocked by content safety filters');
    expect(safety).toContain('Output retries exhausted after 4 attempts');
    expect(safety).toContain('Error ID: 11223344-aaaa-bbbb-cccc-001122334455-1');
    expect(safety).not.toContain('How is agy doing');
    expect(safety).not.toContain('1: Bad');
    expect(safety).not.toContain('Unrelated trailing text');
  });

  test('strips multi-line survey without misdetecting as AskQuestion/Approval while preserving real questions', () => {
    const screen = new VtScreen(120, 30);
    const show = (s: string) => screen.feed('\x1b[2J\x1b[H' + s);

    show([
      '│ ⚠ Our servers are experiencing high traffic right now.',
      '│ Error ID: busy-9988',
      '│ How is agy doing?',
      '│ 1: Bad',
      '│ 2: Fine',
      '│ 3: Good',
      '│ 0: Skip',
    ].join('\r\n'));

    const busy = screen.extractActionableWarningSnippet();
    expect(busy).toContain('high traffic');
    expect(busy).toContain('Error ID: busy-9988');
    expect(busy).not.toContain('How is agy doing');
    expect(busy).not.toContain('1: Bad');
    expect(screen.detectAskQuestionPrompt()).toBeNull();
    expect(screen.detectApprovalPrompt()).toBeNull();

    show('Question 1/1\r\nHow is the code quality?\r\n1. Good\r\n2. Bad\r\n3. Other (type your answer)');
    const q = screen.detectAskQuestionPrompt();
    expect(q).not.toBeNull();
    expect(q?.options.map((o) => o.label)).toEqual(['Good', 'Bad', 'Other (type your answer)']);
  });

  test('fatalWarningTerms covers region, license #3501, safety, credits, busy, ToS disabled without breaking non-fatal notices', () => {
    const screen = new VtScreen(140, 24);
    const show = (s: string) => screen.feed('\x1b[2J\x1b[H' + s);

    for (const nonFatal of [
      '⚠ Update available: agy v1.6.0 is now available!',
      '⚠ Sign-in update needed',
    ]) {
      show(nonFatal);
      expect(screen.extractActionableWarningSnippet()).toBeNull();
    }

    for (const fatal of [
      '⚠ Update available! Notice: FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
      '⚠ Sign-in update needed: Antigravity is not currently available in your location.',
      '⚠ Update available: error #3501 valid license required',
      '⚠ Sign-in update needed: blocked by content safety filters',
      '⚠ Update available: Your AI credits balance is too low to continue',
      '⚠ Sign-in update needed: model overloaded under high traffic',
      '⚠ Update available: disabled for violation of Terms of Service',
    ]) {
      show(fatal);
      expect(screen.extractActionableWarningSnippet()).not.toBeNull();
    }
  });

  test('CLI_LOG_WARN_FAULT_RE captures new warning faults and ignores noise, while isolation preserves read_file & --help probe', () => {
    const sampleLogs = [
      'W1208 12:00:00.000 101 api.go:10] FAILED_PRECONDITION (code 400): User location is not supported',
      'W1208 12:00:01.000 101 api.go:11] Antigravity is not currently available in your location',
      'W1208 12:00:02.000 101 auth.go:22] error #3501 no valid license found',
      'W1208 12:00:03.000 101 gen.go:33] blocked by content safety filters',
      'W1208 12:00:04.000 101 quota.go:44] Your AI credits balance is too low',
      'W1208 12:00:05.000 101 gen.go:55] servers overloaded due to high traffic',
      'W1208 12:00:06.000 101 auth.go:66] service has been disabled for violation of Terms of Service',
      'W1208 12:00:07.000 101 noise.go:77] Terminal sandbox unavailable',
      'W1208 12:00:08.000 101 info.go:88] benign warning message without fault terms',
    ].join('\n');

    const extracted = extractStructuredCliLogErrors(sampleLogs);
    expect(extracted).toHaveLength(7);
    expect(extracted.join('\n')).not.toContain('Terminal sandbox unavailable');
    expect(extracted.join('\n')).not.toContain('benign warning message');

    const root = mkdtempSync(join(tmpdir(), 'agy-pty-iso-'));
    try {
      const pdfPath = join(root, 'doc.pdf');
      const audioPath = join(root, 'clip.mp3');
      const otherPath = join(root, 'secret.txt');
      writeFileSync(pdfPath, 'pdf');
      writeFileSync(audioPath, 'mp3');
      writeFileSync(otherPath, 'secret');
      const gate = prepareWorkspaceControlFiles({ workspaceDir: root, allowedReadFiles: [pdfPath, audioPath] });
      for (const [target, decision] of [
        [pdfPath, 'allow'],
        [audioPath, 'allow'],
        [otherPath, 'deny'],
      ] as const) {
        const res = Bun.spawnSync([process.execPath, 'run', gate.hookGateScriptPath], {
          cwd: root,
          stdin: Buffer.from(JSON.stringify({ tool_name: 'read_file', tool_input: { Path: target } })),
        });
        expect(res.exitCode).toBe(0);
        expect(JSON.parse(res.stdout.toString()).decision).toBe(decision);
      }

      clearTuiBinaryCachesForTest();
      const fakeBin = join(root, process.platform === 'win32' ? 'fake-agy.cmd' : 'fake-agy.sh');
      if (process.platform === 'win32') {
        writeFileSync(fakeBin, '@echo off\r\necho --include-default-customizations --conversation --log-file\r\n');
      } else {
        writeFileSync(fakeBin, '#!/bin/sh\necho "--include-default-customizations --conversation --log-file"\n', { mode: 0o755 });
      }
      const caps = probeAgyCapabilities(fakeBin);
      expect(caps).toEqual({
        supportsIncludeDefaultCustomizations: true,
        supportsConversation: true,
        supportsLogFile: true,
      });
    } finally {
      mkdirSync(root, { recursive: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});
