/*
 * Lumen — GPL-2.0-or-later. Veja LICENSE.
 */

/**
 * A guarda do SPD segura escrita em 0x50-0x57 e deixa leitura passar?
 *
 * Este teste protege a consequencia mais cara que o Lumen pode causar. O SPD
 * guarda os timings que a BIOS le no POST; sobrescrever um deles deixa a
 * maquina sem bootar, sem tela e sem como desfazer pela BIOS — porque a BIOS
 * depende exatamente do que foi perdido.
 *
 * Enquanto havia dois drivers de SMBus escritos a mao, a regra podia viver
 * como comentario. Com drivers portados em volume de uma base em C++, um
 * endereco trocado em qualquer um deles chega ao barramento pelo mesmo
 * caminho. Por isso a regra desceu para o transporte — e por isso ela precisa
 * de um teste que falhe alto se alguem a remover.
 *
 * Nao toca em hardware: usa um barramento de mentira que registra o que
 * receberia. Uso: npm run probe:spd-guard
 */
import { PawnIoSmbus } from '../src/main/engine/hal/smbus.js';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`ASSERCAO FALHOU: ${msg}`);
}

/**
 * Um `PawnIoSmbus` sem PawnIO.
 *
 * A guarda roda dentro de `xfer`, antes de qualquer contato com o driver.
 * Trocamos o modulo por um espiao: se a transacao passar da guarda, ela
 * aparece aqui — e e exatamente isso que nao pode acontecer numa escrita ao
 * SPD.
 */
interface Seen {
  addr: number;
  readWrite: number;
}

function makeBus(): { bus: PawnIoSmbus; seen: Seen[] } {
  const seen: Seen[] = [];
  const fakeModule = {
    execute: (name: string, input: Array<number | bigint>): BigUint64Array => {
      if (name === 'ioctl_smbus_xfer') {
        seen.push({ addr: Number(input[0]), readWrite: Number(input[1]) });
      }
      return new BigUint64Array(5);
    },
    tryExecute: (): BigUint64Array | null => new BigUint64Array(1),
    close: (): void => undefined,
  };

  // O construtor e privado ao modulo so por convencao de tipo; aqui injetamos
  // o espiao no lugar do executor real.
  const bus = new (PawnIoSmbus as unknown as new (
    mod: unknown,
    port: number | null,
    label: string,
  ) => PawnIoSmbus)(fakeModule, null, 'bus de teste');

  return { bus, seen };
}

console.log('--- guarda do SPD (0x50-0x57) ---\n');

let failures = 0;

/* ---- escrita no SPD tem que ser recusada, em todas as formas ---- */

for (let addr = 0x50; addr <= 0x57; addr++) {
  const { bus, seen } = makeBus();
  const hex = `0x${addr.toString(16)}`;

  const attempts: Array<[string, () => void]> = [
    ['writeByte', () => bus.writeByte(addr, 0x00)],
    ['writeByteData', () => bus.writeByteData(addr, 0x00, 0x00)],
    ['writeWordData', () => bus.writeWordData(addr, 0x00, 0x0000)],
    ['writeBlockData', () => bus.writeBlockData(addr, 0x00, new Uint8Array([1, 2, 3]))],
    // Bloco vazio e traduzido para writeByteData; a traducao nao pode ser
    // uma porta dos fundos.
    ['writeBlockData(vazio)', () => bus.writeBlockData(addr, 0x00, new Uint8Array(0))],
  ];

  for (const [nome, run] of attempts) {
    let blocked = false;
    try {
      run();
    } catch {
      blocked = true;
    }
    const reached = seen.some((s) => s.addr === addr && s.readWrite === 0);
    const ok = blocked && !reached;
    if (!ok) {
      failures++;
      console.log(`  FALHA  ${hex} ${nome}: ${reached ? 'CHEGOU AO BARRAMENTO' : 'nao lancou'}`);
    }
  }
  console.log(`  OK     ${hex}  as ${attempts.length} formas de escrita recusadas`);
}

/* ---- leitura do SPD tem que continuar passando ---- */

console.log('');
for (let addr = 0x50; addr <= 0x57; addr++) {
  const { bus, seen } = makeBus();
  const hex = `0x${addr.toString(16)}`;
  let threw = false;
  try {
    bus.readByteData(addr, 0x02);
  } catch {
    threw = true;
  }
  const ok = !threw && seen.some((s) => s.addr === addr && s.readWrite === 1);
  if (!ok) {
    failures++;
    console.log(`  FALHA  ${hex} readByteData foi bloqueada — detectar RAM depende dela`);
  } else {
    console.log(`  OK     ${hex}  leitura permitida`);
  }
}

/* ---- enderecos de RGB vizinhos NAO podem ser pegos junto ---- */

console.log('');
const rgbAddrs = [
  [0x58, 'Kingston Fury / HyperX slot 0'],
  [0x59, 'Kingston Fury / HyperX slot 1'],
  [0x5f, 'Kingston Fury / HyperX slot 7'],
  [0x77, 'Corsair DRAM'],
  [0x4f, 'logo abaixo da faixa'],
  [0x6a, 'ASRock Polychrome'],
] as const;

for (const [addr, label] of rgbAddrs) {
  const { bus, seen } = makeBus();
  const hex = `0x${addr.toString(16)}`;
  let threw = false;
  try {
    bus.writeByteData(addr, 0x00, 0x00);
  } catch {
    threw = true;
  }
  const ok = !threw && seen.some((s) => s.addr === addr && s.readWrite === 0);
  if (!ok) {
    failures++;
    console.log(`  FALHA  ${hex} (${label}) foi bloqueado — a guarda esta larga demais`);
  } else {
    console.log(`  OK     ${hex}  ${label}: escrita permitida`);
  }
}

console.log('');
assert(failures === 0, `${failures} verificacao(oes) falharam`);
console.log('TODOS OS TESTES PASSARAM');
