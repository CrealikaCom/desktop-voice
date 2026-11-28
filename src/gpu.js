// Is there a real graphics card? A discrete NVIDIA or AMD card, or an Intel Arc card, makes the backend
// run Silero and Kokoro on the GPU; integrated graphics and the processor alone leave synthesis to the
// page (ONNX Runtime Web on WASM). The answer is a guess from what the system reports; the user can
// override it on the Models tab.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const GB = 1024 ** 3;

// Linux: PCI display devices under /sys/class/drm. NVIDIA (0x10de) is always discrete; AMD (0x1002)
// counts when it has at least 4 GB of its own memory; Intel (0x8086) only for Arc (DG2 and later, which
// expose their memory through the xe/i915 lmem files).
async function linuxCards(root = '/sys/class/drm') {
  const cards = [];
  for (const name of (await fs.readdir(root).catch(() => [])).filter((n) => /^card\d+$/.test(n))) {
    const dev = path.join(root, name, 'device');
    const read = (f) => fs.readFile(path.join(dev, f), 'utf8').then((s) => s.trim()).catch(() => null);
    const vendor = await read('vendor');
    if (!vendor) continue;
    const vram = Number(await read('mem_info_vram_total')) || 0;
    const lmem = Number(await read('lmem_total_bytes')) || 0;
    const real = vendor === '0x10de' || (vendor === '0x1002' && vram >= 4 * GB) || (vendor === '0x8086' && lmem >= 4 * GB);
    cards.push({ vendor: { '0x10de': 'NVIDIA', '0x1002': 'AMD', '0x8086': 'Intel' }[vendor] ?? vendor, memory: vram || lmem || null, real });
  }
  return cards;
}

// Windows: video controllers by name; AdapterRAM is capped at 4 GB in WMI, so names decide.
async function windowsCards() {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress'], { timeout: 15000, windowsHide: true });
  const list = [JSON.parse(stdout || '[]')].flat();
  return list.map((c) => {
    const name = String(c.Name ?? '');
    const real = /NVIDIA|GeForce|Quadro|RTX|Radeon\s+(RX|Pro)|Intel\(R\)\s+Arc/i.test(name) && !/Radeon\(TM\)\s+Graphics|Vega\s+\d+\s+Graphics/i.test(name);
    return { vendor: name, memory: Number(c.AdapterRAM) || null, real };
  });
}

/** { real: boolean, cards: [{vendor, memory, real}] }; never throws. */
export async function detectGpu({ platform = process.platform, drmRoot } = {}) {
  try {
    let cards = [];
    if (platform === 'linux') cards = await linuxCards(drmRoot);
    else if (platform === 'win32') cards = await windowsCards();
    // Apple Silicon: the GPU is part of the chip and fast enough for these models.
    else if (platform === 'darwin') cards = [{ vendor: 'Apple', memory: null, real: process.arch === 'arm64' }];
    return { real: cards.some((c) => c.real), cards };
  } catch {
    return { real: false, cards: [] };
  }
}
