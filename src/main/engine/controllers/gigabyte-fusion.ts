/*
 * Lumen — GPL-2.0-or-later. Veja LICENSE.
 *
 * Driver portado do OpenRGB (GPL-2.0-or-later), release_1.1:
 *   Controllers/GigabyteRGBFusionController/GigabyteRGBFusionController.{h,cpp}
 *   Controllers/GigabyteRGBFusionController/GigabyteRGBFusionControllerDetect.cpp
 *   Controllers/GigabyteRGBFusionController/RGBController_GigabyteRGBFusion.cpp
 *   Controllers/GigabyteRGBFusion2SMBusController/GigabyteRGBFusion2SMBusController.{h,cpp}
 *   Controllers/GigabyteRGBFusion2SMBusController/GigabyteRGBFusion2SMBusControllerDetect.cpp
 *   Controllers/GigabyteRGBFusion2SMBusController/RGBController_GigabyteRGBFusion2SMBus.cpp
 *   Controllers/GigabyteRGBFusion2DRAMController/GigabyteRGBFusion2DRAMController.{h,cpp}
 *   Controllers/GigabyteRGBFusion2DRAMController/GigabyteRGBFusion2DRAMControllerDetect.cpp
 *   Controllers/GigabyteRGBFusion2DRAMController/RGBController_GigabyteRGBFusion2DRAM.cpp
 * Autores originais: Adam Honse (CalcProgrammer1) e Matt Harper.
 */

/**
 * Gigabyte RGB Fusion sobre SMBus — tres protocolos, nenhum parecido com o
 * outro, no mesmo arquivo porque sao a mesma familia de produto.
 *
 *   0x28  RGB Fusion 1.0, placa-mae. Registradores em dois BANCOS, dois canais
 *         de duas cores solidas. Assinatura: 0xF2 devolve 0xC4.
 *   0x68  RGB Fusion 2.0, placa-mae. Dez "slots" de 16 bytes cada; cada slot e
 *         um efeito completo (modo, cor, temporizadores). Sem assinatura.
 *   0x67  RGB Fusion 2.0, memoria Aorus. Um buffer de 32 bytes com mascara de
 *         LEDs. Assinatura: 0xED devolve 0x3282 e 0xEB devolve 0x0800.
 *
 * ---------------------------------------------------------------------------
 * Fusion 1.0 (0x28)
 * ---------------------------------------------------------------------------
 *
 * O registrador 0xF0 escolhe o banco, e o MESMO endereco significa coisas
 * diferentes em cada um — 0x03 e "modo do canal 0" no banco 0 e "aplicar a cor
 * do canal 0" no banco 1. Por isso todo acesso aqui comeca trocando de banco.
 *
 *   banco 0   0x02        habilita o controle por software (valor 0x09; o que
 *                         os bits significam nao esta documentado em lugar
 *                         nenhum — e o que o original escreve)
 *             0x03 / 0x13 modo do canal 0 / canal 1
 *             0x06..0x09  temporizadores 0 e 1 do canal 0 (MSB, LSB)
 *             0x16..0x19  temporizadores 0 e 1 do canal 1
 *             0xF2        leitura: 0xC4 e a assinatura da familia
 *   banco 1   0x00..0x02  R, G, B do canal 0
 *             0x03        escrever 0x01 carrega a cor do canal 0
 *             0x08..0x0A  R, G, B do canal 1
 *             0x0B        escrever 0x01 carrega a cor do canal 1
 *
 * A cor so acende quando o registrador de modo e reescrito: e o "commit" deste
 * firmware. E na escrita o valor do modo vai somado de 0x10 — a leitura
 * devolve o modo sem esse deslocamento (e o que o `GetDeviceMode` do original
 * assume ao comparar o valor lido direto com 0x00/0x01/0x02).
 *
 * ---------------------------------------------------------------------------
 * Fusion 2.0 placa-mae (0x68)
 * ---------------------------------------------------------------------------
 *
 * Dez slots de 16 bytes, um por zona. O slot nao guarda so a cor: guarda o
 * efeito inteiro daquela zona, entao trocar de modo e reescrever os dez slots.
 *
 *   slot[0x01]  modo          slot[0x08..0x09]  temporizador 1 (LSB, MSB)
 *   slot[0x02]  brilho        slot[0x0A..0x0B]  temporizador 2
 *   slot[0x04]  azul          slot[0x0C..0x0D]  temporizador 3
 *   slot[0x05]  verde         slot[0x0E]        opcao 1 (varia por modo)
 *   slot[0x06]  vermelho      slot[0x0F]        opcao 2 (varia por modo)
 *
 * Os slots vao ao fio em PARES: um bloco de 32 bytes no registrador
 * `0x20 + 2*(slot/2)` carrega dois slots de uma vez. Nao existe transferencia
 * de 16 bytes — querer escrever o slot impar obriga a mandar o par tambem.
 * Como nao ha como LER o estado do device, um par escrito por outra aplicacao
 * se perde; isso e limitacao do protocolo, nao nossa.
 *
 * Nada acende antes de `0x17 = 0x01FF`. Esse apply e o que torna seguro
 * agrupar as escritas (ver `writeAllPairs`).
 *
 * **Sem assinatura.** O original identifica a placa pelo DMI contra uma lista
 * de 21 modelos e usa um `write_quick` em 0x68 apenas como teste de presenca.
 * Mantemos a lista: 0x68 e um endereco banal de SMBus, e um ACK sozinho nao
 * autoriza despejar 32 bytes num device desconhecido.
 *
 * ---------------------------------------------------------------------------
 * Fusion 2.0 memoria (0x67)
 * ---------------------------------------------------------------------------
 *
 * Um unico buffer de 32 bytes no registrador 0x20, seguido de
 * `0x28 = 0x0F` para aplicar.
 *
 *   buf[0x00]  mascara de bits dos LEDs que o pacote afeta
 *   buf[0x09]  modo        buf[0x0C]  azul
 *   buf[0x0A]  brilho      buf[0x0D]  verde
 *                          buf[0x0E]  vermelho
 *
 * Nao existe modo "Direct" no firmware. O que existe e um truque: Pulse com
 * quatro bytes de configuracao especificos (16, 22, 29, 30) deixa de pulsar e
 * passa a aceitar um LED por pacote, selecionado pela mascara. O original
 * chama isso de modo 0xFF, que nunca vai ao fio.
 */
import type { RGB } from '../../../shared/types.js';
import type {
  Controller,
  ControllerDetector,
  ControllerMode,
  ControllerZone,
  DetectionContext,
  SetModeOptions,
  SmbusBus,
} from '../hal/types.js';
import { sleepSync } from '../hal/timing.js';

/* ------------------------------------------------------------------ *
 * Utilitarios comuns                                                 *
 * ------------------------------------------------------------------ */

function toByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value) & 0xff;
}

/** Clampeia respeitando faixas invertidas (`min > max`, comum nestes modos). */
function clampToRange(value: number, a: number, b: number): number {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return Math.max(lo, Math.min(hi, Math.round(value)));
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function hex2(value: number): string {
  return `0x${value.toString(16).toUpperCase().padStart(2, '0')}`;
}

function packRgb(color: RGB): number {
  return (toByte(color.r) << 16) | (toByte(color.g) << 8) | toByte(color.b);
}

/**
 * Velocidade efetiva de um modo: o que quem chama pediu, limitado a faixa do
 * modo, ou o padrao do modo quando nada foi pedido.
 */
function resolveSpeed(mode: ControllerMode, requested: number | undefined): number {
  if (!mode.speed) return 0;
  return clampToRange(requested ?? mode.speed.default, mode.speed.min, mode.speed.max);
}

/**
 * Brilho efetivo. Modos sem brilho devolvem 0 de proposito: no OpenRGB o campo
 * fica em zero nesses modos e e esse zero que chega ao fio nos protocolos que
 * escrevem o brilho sem perguntar.
 */
function resolveBrightness(mode: ControllerMode, requested: number | undefined): number {
  if (!mode.brightness) return 0;
  return clampToRange(requested ?? mode.brightness.default, mode.brightness.min, mode.brightness.max);
}

/**
 * O firmware da Gigabyte precisa de um respiro entre transacoes. O original
 * nao pausa — mas o original tambem roda sobre um i2c-dev que serializa de
 * outro jeito. 1 ms e o mesmo valor que o Polychrome usa aqui e que o SMBus
 * absorve sem aparecer no tempo de quadro.
 */
const WRITE_DELAY_MS = 1;

/* ================================================================== *
 * RGB Fusion 1.0 — placa-mae em 0x28                                 *
 * ================================================================== */

const FUSION1_ADDRESS = 0x28;

/** Registrador de troca de banco, valido nos dois bancos. */
const FUSION1_REG_BANK_SWITCH = 0xf0;

const FUSION1_BANK_CONTROL = 0x00;
const FUSION1_BANK_COLOR = 0x01;

/** Banco 0: modos e temporizadores. */
const FUSION1_BANK0 = {
  /**
   * Habilita o controle por software. O valor 0x09 vem do original; nao ha
   * documentacao do que cada bit faz.
   */
  ENABLE: 0x02,
  CH0_MODE: 0x03,
  CH0_TIMER0_MSB: 0x06,
  CH0_TIMER0_LSB: 0x07,
  CH0_TIMER1_MSB: 0x08,
  CH0_TIMER1_LSB: 0x09,
  CH1_MODE: 0x13,
  CH1_TIMER0_MSB: 0x16,
  CH1_TIMER0_LSB: 0x17,
  CH1_TIMER1_MSB: 0x18,
  CH1_TIMER1_LSB: 0x19,
  /** Leitura: assinatura da familia. */
  SIGNATURE: 0xf2,
} as const;

/** Banco 1: cores. */
const FUSION1_BANK1 = {
  CH0_R: 0x00,
  CH0_G: 0x01,
  CH0_B: 0x02,
  /** Escrever 0x01 aqui carrega a cor do canal 0. */
  CH0_LOAD: 0x03,
  CH1_R: 0x08,
  CH1_G: 0x09,
  CH1_B: 0x0a,
  /** Escrever 0x01 aqui carrega a cor do canal 1. */
  CH1_LOAD: 0x0b,
} as const;

const FUSION1_ENABLE_VALUE = 0x09;
const FUSION1_LOAD_VALUE = 0x01;

/** Valor que 0xF2 devolve numa placa com Fusion 1.0. */
const FUSION1_SIGNATURE = 0xc4;

/** Deslocamento somado ao modo na ESCRITA (a leitura vem sem ele). */
const FUSION1_WRITE_MODE_OFST = 0x10;

const FUSION1_MODE_VALUE = {
  STATIC: 0x00,
  BREATHING: 0x01,
  FLASHING: 0x02,
} as const;

/**
 * Velocidade aqui nao e um numero, e um indice: 0 lento, 1 normal, 2 rapido.
 * Cada indice escolhe um par de temporizadores de 16 bits.
 */
const FUSION1_SPEED = { min: 0, max: 2, default: 1 } as const;

/** `[timer0, timer1]` por indice de velocidade, copiado do original. */
const FUSION1_SPEED_TABLE: readonly (readonly [number, number])[] = [
  [0x01e0, 0x4000],
  [0x00f0, 0x2000],
  [0x0078, 0x1000],
];

/** Duas zonas de um LED: o original nomeia os dois canais assim. */
const FUSION1_ZONE_NAMES = ['Motherboard', 'RGB Header'] as const;

const FUSION1_MODES: readonly ControllerMode[] = [
  {
    // O original chama este modo de "Direct" na UI e usa o valor do Static: e
    // o unico que aceita uma cor por canal sem animar.
    name: 'Direct',
    value: FUSION1_MODE_VALUE.STATIC,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
  },
  {
    name: 'Breathing',
    value: FUSION1_MODE_VALUE.BREATHING,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: FUSION1_SPEED,
  },
  {
    name: 'Flashing',
    value: FUSION1_MODE_VALUE.FLASHING,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: FUSION1_SPEED,
  },
];

const FUSION1_DIRECT_MODE_INDEX = 0;

interface Fusion1Info {
  bus: SmbusBus;
  address: number;
  /** Modo lido do device na deteccao, em valor de fio. */
  activeModeValue: number;
}

/** Exportada para o `scripts/probe-gigabyte.ts`; o app a obtem pelo detector. */
export class GigabyteFusion1Controller implements Controller {
  readonly id: string;
  readonly name = 'Gigabyte Motherboard';
  readonly vendor = 'Gigabyte';
  readonly type = 'motherboard' as const;
  readonly location: string;
  /** Placa-mae por SMBus: barramento lento, compartilhado com o SPD. */
  readonly transport = 'smbus' as const;
  readonly version = 'RGB Fusion 1.0';
  readonly serial = '';

  readonly zones: readonly ControllerZone[] = FUSION1_ZONE_NAMES.map((name) => ({
    name,
    type: 'single' as const,
    ledCount: 1,
    ledsMin: 1,
    ledsMax: 1,
  }));
  readonly modes: readonly ControllerMode[] = FUSION1_MODES;
  readonly ledCount = FUSION1_ZONE_NAMES.length;
  readonly ledNames: readonly string[] = FUSION1_ZONE_NAMES;
  readonly directModeIndex = FUSION1_DIRECT_MODE_INDEX;

  /**
   * Placa-mae Gigabyte: a iluminacao volta sozinha depois de desligar da
   * tomada, o que so acontece se o controlador guardar o estado em memoria
   * nao volatil. Nao ha comando de save no protocolo justamente porque ele
   * nao precisa de um — o mesmo desenho do ASRock Polychrome v2.
   *
   * Nao da para medir sem o hardware; na duvida, o contrato do projeto manda
   * marcar `true` num controlador de placa-mae, e e o que esta marcado.
   */
  readonly writeWearRisk = true;

  private readonly bus: SmbusBus;
  private readonly address: number;

  /** Banco selecionado agora, para nao reescrever 0xF0 a cada acesso. */
  private currentBank = -1;
  /** O "enable" do banco 0 ja foi escrito nesta sessao? */
  private enabled = false;

  private activeMode: number;
  private activeSpeed: number;
  private readonly ledColors: RGB[];
  /** Ultima cor escrita por canal, em 0xRRGGBB, ou -1 quando desconhecida. */
  private readonly lastWritten: number[];

  constructor(info: Fusion1Info) {
    this.bus = info.bus;
    this.address = info.address;

    this.id = `gigabyte-fusion1:${slug(info.bus.name)}:${info.address.toString(16)}`;
    this.location = `${info.bus.name}, address ${hex2(info.address)}`;

    const modeIdx = FUSION1_MODES.findIndex((m) => m.value === info.activeModeValue);
    this.activeMode = modeIdx >= 0 ? modeIdx : FUSION1_DIRECT_MODE_INDEX;
    this.activeSpeed = FUSION1_MODES[this.activeMode]?.speed?.default ?? FUSION1_SPEED.default;

    this.ledColors = FUSION1_ZONE_NAMES.map(() => ({ r: 0, g: 0, b: 0 }));
    this.lastWritten = FUSION1_ZONE_NAMES.map(() => -1);
  }

  getActiveMode(): number {
    return this.activeMode;
  }

  setMode(modeIndex: number, options: SetModeOptions): void {
    const mode = FUSION1_MODES[modeIndex];
    if (!mode) {
      throw new Error(`modo ${modeIndex} nao existe no RGB Fusion 1.0`);
    }

    this.activeMode = modeIndex;
    this.activeSpeed = resolveSpeed(mode, options.speed);

    if (options.colors && options.colors.length > 0) {
      for (let i = 0; i < this.ledColors.length; i++) {
        this.ledColors[i] = options.colors[i % options.colors.length]!;
      }
    }

    // `setMode` e uma ordem para ESTABELECER o estado, nao para presumi-lo:
    // esquecemos o que achavamos que estava escrito e mandamos tudo de novo.
    // Foi essa presuncao que travou a memoria Kingston num bug antigo.
    this.lastWritten.fill(-1);

    this.ensureEnabled();
    this.writeMode(mode.value, this.activeSpeed);
    this.writeAllColors();
  }

  updateLeds(colors: readonly RGB[]): void {
    const count = Math.min(colors.length, this.ledCount);
    for (let i = 0; i < count; i++) {
      this.ledColors[i] = colors[i]!;
    }
    this.ensureEnabled();
    this.writeAllColors();
  }

  updateZoneLeds(zoneIndex: number, colors: readonly RGB[]): void {
    if (zoneIndex < 0 || zoneIndex >= this.zones.length) {
      throw new Error(`zona ${zoneIndex} nao existe no RGB Fusion 1.0`);
    }
    const color = colors[0];
    if (!color) return;

    this.ledColors[zoneIndex] = color;
    this.ensureEnabled();
    this.writeLedColor(zoneIndex);
  }

  close(): void {
    // Nada a liberar: o barramento SMBus e do HAL, nao nosso.
  }

  /* ---------------------------------------------------------------- *
   * Programacao do device                                            *
   * ---------------------------------------------------------------- */

  /**
   * Habilita o controle por software.
   *
   * No original isso esta no construtor. Aqui nao pode estar: o detector
   * constroi candidatos e o contrato proibe IO no construtor. Entao acontece
   * na primeira escrita de verdade, que e o momento em que importa.
   */
  private ensureEnabled(): void {
    if (this.enabled) return;
    this.switchBank(FUSION1_BANK_CONTROL);
    this.write(FUSION1_BANK0.ENABLE, FUSION1_ENABLE_VALUE);
    this.enabled = true;
  }

  private writeAllColors(): void {
    for (let led = 0; led < this.ledCount; led++) {
      this.writeLedColor(led);
    }
  }

  /**
   * Escreve a cor de um canal e a carrega.
   *
   * A sequencia nao e negociavel: cor no banco 1, "load" no registrador do
   * canal, e de volta ao banco 0 para REESCREVER o modo. E a reescrita do modo
   * que faz o firmware aplicar a cor. O modo reescrito e o que o device
   * reporta agora, nao o que achamos que ele tem — como no original.
   */
  private writeLedColor(led: number): void {
    const color = this.ledColors[led] ?? { r: 0, g: 0, b: 0 };
    const packed = packRgb(color);

    // Cada escrita aqui e uma gravacao em memoria nao volatil (ver
    // `writeWearRisk`): nao repetimos o que nao mudou.
    if (this.lastWritten[led] === packed) return;
    this.lastWritten[led] = -1;

    const isCh0 = led === 0;

    this.switchBank(FUSION1_BANK_COLOR);
    this.write(isCh0 ? FUSION1_BANK1.CH0_R : FUSION1_BANK1.CH1_R, toByte(color.r));
    this.write(isCh0 ? FUSION1_BANK1.CH0_G : FUSION1_BANK1.CH1_G, toByte(color.g));
    this.write(isCh0 ? FUSION1_BANK1.CH0_B : FUSION1_BANK1.CH1_B, toByte(color.b));
    this.write(isCh0 ? FUSION1_BANK1.CH0_LOAD : FUSION1_BANK1.CH1_LOAD, FUSION1_LOAD_VALUE);

    const modeReg = isCh0 ? FUSION1_BANK0.CH0_MODE : FUSION1_BANK0.CH1_MODE;
    this.switchBank(FUSION1_BANK_CONTROL);
    const mode = this.bus.readByteData(this.address, modeReg);
    this.write(modeReg, mode + FUSION1_WRITE_MODE_OFST);

    this.lastWritten[led] = packed;
  }

  /** Modo e temporizadores, nos dois canais. */
  private writeMode(modeValue: number, speedIndex: number): void {
    const timers = FUSION1_SPEED_TABLE[speedIndex] ?? FUSION1_SPEED_TABLE[FUSION1_SPEED.default]!;

    this.switchBank(FUSION1_BANK_CONTROL);

    this.write(FUSION1_BANK0.CH0_MODE, modeValue + FUSION1_WRITE_MODE_OFST);
    this.writeTimers(
      FUSION1_BANK0.CH0_TIMER0_MSB,
      FUSION1_BANK0.CH0_TIMER0_LSB,
      FUSION1_BANK0.CH0_TIMER1_MSB,
      FUSION1_BANK0.CH0_TIMER1_LSB,
      timers,
    );

    this.write(FUSION1_BANK0.CH1_MODE, modeValue + FUSION1_WRITE_MODE_OFST);
    this.writeTimers(
      FUSION1_BANK0.CH1_TIMER0_MSB,
      FUSION1_BANK0.CH1_TIMER0_LSB,
      FUSION1_BANK0.CH1_TIMER1_MSB,
      FUSION1_BANK0.CH1_TIMER1_LSB,
      timers,
    );
  }

  private writeTimers(
    t0msb: number,
    t0lsb: number,
    t1msb: number,
    t1lsb: number,
    timers: readonly [number, number],
  ): void {
    this.write(t0msb, (timers[0] >> 8) & 0xff);
    this.write(t0lsb, timers[0] & 0xff);
    this.write(t1msb, (timers[1] >> 8) & 0xff);
    this.write(t1lsb, timers[1] & 0xff);
  }

  private switchBank(bank: number): void {
    if (this.currentBank === bank) return;
    this.bus.writeByteData(this.address, FUSION1_REG_BANK_SWITCH, bank);
    sleepSync(WRITE_DELAY_MS);
    this.currentBank = bank;
  }

  private write(register: number, value: number): void {
    this.bus.writeByteData(this.address, register, value & 0xff);
    sleepSync(WRITE_DELAY_MS);
  }
}

/**
 * Teste de assinatura do Fusion 1.0: 0xF2 tem que devolver 0xC4.
 *
 * O original tenta antes um `write_quick` como teste de presenca; nao temos
 * esse tipo de transacao no HAL e nao queremos uma escrita cega num endereco
 * ainda nao identificado. `probe` (leitura) faz o mesmo papel, e a leitura de
 * 0xF2 e que decide.
 *
 * Nao trocamos de banco antes: o original le 0xF2 no banco em que a placa
 * acordou, logo o registrador responde nos dois.
 */
function testFusion1(bus: SmbusBus, log: (msg: string) => void): boolean {
  if (!bus.probe(FUSION1_ADDRESS)) return false;

  try {
    const signature = bus.readByteData(FUSION1_ADDRESS, FUSION1_BANK0.SIGNATURE);
    if (signature !== FUSION1_SIGNATURE) {
      log(
        `[fusion1] ${bus.name}: ${hex2(FUSION1_ADDRESS)} respondeu, mas 0xF2 devolveu ` +
          `${hex2(signature)} em vez de ${hex2(FUSION1_SIGNATURE)}; ignorando`,
      );
      return false;
    }
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[fusion1] ${bus.name}: assinatura ilegivel em ${hex2(FUSION1_ADDRESS)}: ${message}`);
    return false;
  }
}

/**
 * Le o modo ativo.
 *
 * Precisa trocar para o banco 0 — no banco 1 o registrador 0x03 e o "load" do
 * canal 0, e leriamos outra coisa. A escrita de 0xF0 acontece depois da
 * assinatura confirmada, nunca antes.
 */
function readFusion1Mode(bus: SmbusBus): number | null {
  try {
    bus.writeByteData(FUSION1_ADDRESS, FUSION1_REG_BANK_SWITCH, FUSION1_BANK_CONTROL);
    sleepSync(WRITE_DELAY_MS);
    return bus.readByteData(FUSION1_ADDRESS, FUSION1_BANK0.CH0_MODE);
  } catch {
    return null;
  }
}

export const gigabyteFusion1Detector: ControllerDetector = {
  name: 'Gigabyte RGB Fusion SMBus',

  detect(ctx: DetectionContext): Controller[] {
    const found: Controller[] = [];

    for (const bus of ctx.smbus) {
      try {
        if (!testFusion1(bus, ctx.log)) continue;

        const activeModeValue = readFusion1Mode(bus) ?? FUSION1_MODE_VALUE.STATIC;
        ctx.log(
          `[fusion1] ${bus.name}: RGB Fusion 1.0 confirmado em ${hex2(FUSION1_ADDRESS)} ` +
            `(modo atual ${hex2(activeModeValue)})`,
        );

        found.push(
          new GigabyteFusion1Controller({
            bus,
            address: FUSION1_ADDRESS,
            activeModeValue,
          }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.log(`[fusion1] ${bus.name}: falha na deteccao: ${message}`);
      }
    }

    return found;
  },
};

/* ================================================================== *
 * RGB Fusion 2.0 — placa-mae em 0x68                                 *
 * ================================================================== */

const FUSION2_ADDRESS = 0x68;

/** Primeiro registrador de bloco. Cada par de slots fica em 0x20 + 2*par. */
const FUSION2_LED_START_ADDR = 0x20;
/** Escrever 0x01FF aqui aplica tudo que foi carregado nos slots. */
const FUSION2_APPLY_ADDR = 0x17;
const FUSION2_ACTION_APPLY = 0x01ff;

/** Quantos slots o protocolo tem. Dez, independente do que a placa usa. */
const FUSION2_SLOT_COUNT = 10;
const FUSION2_SLOT_SIZE = 16;
/** Um bloco carrega DOIS slots; nao existe transferencia de 16 bytes. */
const FUSION2_BLOCK_SIZE = FUSION2_SLOT_SIZE * 2;

/** Deslocamentos dentro de um slot de 16 bytes. */
const FUSION2_IDX = {
  MODE: 0x01,
  /** Tambem e o "brilho maximo"; o original usa o mesmo indice para os dois. */
  BRIGHTNESS: 0x02,
  MIN_BRIGHTNESS: 0x03,
  BLUE: 0x04,
  GREEN: 0x05,
  RED: 0x06,
  WHITE: 0x07,
  TIMER_1_LSB: 0x08,
  TIMER_1_MSB: 0x09,
  TIMER_2_LSB: 0x0a,
  TIMER_2_MSB: 0x0b,
  TIMER_3_LSB: 0x0c,
  TIMER_3_MSB: 0x0d,
  OPT_1: 0x0e,
  OPT_2: 0x0f,
} as const;

const FUSION2_MODE_VALUE = {
  PULSE: 0x01,
  MUSIC: 0x02,
  COLOR_CYCLE: 0x03,
  STATIC: 0x04,
  FLASHING: 0x05,
  TRANSITION: 0x09,
  DIGITAL_WAVE: 0x0a,
  DIGITAL_A: 0x0b,
  DIGITAL_B: 0x0c,
  DIGITAL_C: 0x0d,
  DIGITAL_D: 0x0f,
  DIGITAL_E: 0x10,
  DIGITAL_F: 0x11,
  DIGITAL_G: 0x12,
} as const;

const FUSION2_SPEED_FAST = 0x01;
const FUSION2_SPEED_NORMAL = 0x02;
const FUSION2_SPEED_SLOW = 0x04;
const FUSION2_DIGITAL_SPEED = 0x91;
const FUSION2_DIGITAL_SPEED_MIN = 0xe6;
const FUSION2_DIGITAL_SPEED_MAX = 0x32;

const FUSION2_BRIGHTNESS = { min: 0x0f, max: 0x64, default: 0x64 } as const;

/** Brilho que o firmware recebe nos modos que nao expoem brilho na UI. */
const FUSION2_DEFAULT_BRIGHTNESS = 0x64;

/**
 * Nomes de zona do original. Os "???" sao honestos: o autor nao descobriu a
 * que correspondem e preferiu nao inventar. Mantemos assim — chamar de "Zona
 * 6" sugeriria um conhecimento que ninguem tem.
 */
const FUSION2_ZONE_NAMES = [
  'CPU',
  '???',
  'Motherboard Logo',
  'Case Rear',
  'Case',
  '???',
  '???',
  'ARGB Header 1',
  'ARGB Header 2',
  '???',
] as const;

const FUSION2_MODES: readonly ControllerMode[] = [
  {
    // Como no Fusion 1.0: "Direct" e o Static, o unico que nao animar.
    name: 'Direct',
    value: FUSION2_MODE_VALUE.STATIC,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
  },
  {
    name: 'Pulse',
    value: FUSION2_MODE_VALUE.PULSE,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: { min: FUSION2_SPEED_SLOW, max: FUSION2_SPEED_FAST, default: FUSION2_SPEED_NORMAL },
  },
  {
    // Unico modo cuja faixa NAO e invertida: no original speed_min = 0x01 e
    // speed_max = 0x04, porque aqui a velocidade e o numero de piscadas.
    name: 'Flashing',
    value: FUSION2_MODE_VALUE.FLASHING,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: { min: 0x01, max: 0x04, default: 0x02 },
  },
  {
    name: 'Color Cycle',
    value: FUSION2_MODE_VALUE.COLOR_CYCLE,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: { min: FUSION2_SPEED_SLOW, max: FUSION2_SPEED_FAST, default: FUSION2_SPEED_NORMAL },
    brightness: FUSION2_BRIGHTNESS,
  },
  {
    name: 'Digital Wave',
    value: FUSION2_MODE_VALUE.DIGITAL_WAVE,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: { min: 0xff, max: 0x49, default: 0xc1 },
    brightness: FUSION2_BRIGHTNESS,
  },
  {
    name: 'Digital A',
    value: FUSION2_MODE_VALUE.DIGITAL_A,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: {
      min: FUSION2_DIGITAL_SPEED_MIN,
      max: FUSION2_DIGITAL_SPEED_MAX,
      default: FUSION2_DIGITAL_SPEED,
    },
  },
  {
    name: 'Digital B',
    value: FUSION2_MODE_VALUE.DIGITAL_B,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: { min: 0xf0, max: 0x3c, default: 0xa0 },
  },
  {
    name: 'Digital C',
    value: FUSION2_MODE_VALUE.DIGITAL_C,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: {
      min: FUSION2_DIGITAL_SPEED_MIN,
      max: FUSION2_DIGITAL_SPEED_MAX,
      default: FUSION2_DIGITAL_SPEED,
    },
  },
  {
    name: 'Digital D',
    value: FUSION2_MODE_VALUE.DIGITAL_D,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: {
      min: FUSION2_DIGITAL_SPEED_MIN,
      max: FUSION2_DIGITAL_SPEED_MAX,
      default: FUSION2_DIGITAL_SPEED,
    },
    brightness: FUSION2_BRIGHTNESS,
  },
  {
    name: 'Digital E',
    value: FUSION2_MODE_VALUE.DIGITAL_E,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: { min: 0x96, max: FUSION2_DIGITAL_SPEED_MAX, default: 0x6e },
  },
  {
    name: 'Digital F',
    value: FUSION2_MODE_VALUE.DIGITAL_F,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: {
      min: FUSION2_DIGITAL_SPEED_MIN,
      max: FUSION2_DIGITAL_SPEED_MAX,
      default: FUSION2_DIGITAL_SPEED,
    },
    brightness: FUSION2_BRIGHTNESS,
  },
  {
    name: 'Digital G',
    value: FUSION2_MODE_VALUE.DIGITAL_G,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: { min: 0x8c, max: 0x46, default: 0x6e },
    brightness: FUSION2_BRIGHTNESS,
  },
];

const FUSION2_DIRECT_MODE_INDEX = 0;

interface Fusion2Info {
  bus: SmbusBus;
  address: number;
  /** Modelo da placa, vindo do DMI. E o nome que o original mostra. */
  boardName: string;
}

/** Exportada para o `scripts/probe-gigabyte.ts`. */
export class GigabyteFusion2SmbusController implements Controller {
  readonly id: string;
  readonly name: string;
  readonly vendor = 'Gigabyte';
  readonly type = 'motherboard' as const;
  readonly location: string;
  readonly transport = 'smbus' as const;
  readonly version = 'RGB Fusion 2.0 SMBus';
  readonly serial = '';

  readonly zones: readonly ControllerZone[] = FUSION2_ZONE_NAMES.map((name) => ({
    name,
    type: 'single' as const,
    ledCount: 1,
    ledsMin: 1,
    ledsMax: 1,
  }));
  readonly modes: readonly ControllerMode[] = FUSION2_MODES;
  readonly ledCount = FUSION2_SLOT_COUNT;
  readonly ledNames: readonly string[] = FUSION2_ZONE_NAMES;
  readonly directModeIndex = FUSION2_DIRECT_MODE_INDEX;

  /**
   * Mesma razao do Fusion 1.0: a placa lembra a iluminacao depois de ficar
   * sem energia, o que exige memoria nao volatil, e o protocolo nao tem
   * comando de save. Nao verificado em hardware; `true` e o lado seguro que o
   * contrato do projeto pede para placa-mae.
   */
  readonly writeWearRisk = true;

  private readonly bus: SmbusBus;
  private readonly address: number;

  /**
   * Os dez slots, contiguos — 160 bytes.
   *
   * Contiguo porque e assim que o original os declara (`led_data[10][16]`) e
   * e isso que faz o bloco de 32 bytes funcionar: ele e a fatia de dois slots
   * vizinhos na memoria, sem nenhuma remontagem.
   */
  private readonly slotData = new Uint8Array(FUSION2_SLOT_COUNT * FUSION2_SLOT_SIZE);
  /** Copia do que cada par de slots tinha na ultima escrita que foi ao fio. */
  private readonly lastSent = new Uint8Array(FUSION2_SLOT_COUNT * FUSION2_SLOT_SIZE);
  private readonly pairSent: boolean[] = new Array(FUSION2_SLOT_COUNT / 2).fill(false);

  private activeMode = FUSION2_DIRECT_MODE_INDEX;
  private activeSpeed: number;
  private activeBrightness: number;
  private readonly ledColors: RGB[];

  constructor(info: Fusion2Info) {
    this.bus = info.bus;
    this.address = info.address;

    this.name = info.boardName.length > 0 ? info.boardName : 'Gigabyte Motherboard';
    this.id = `gigabyte-fusion2:${slug(info.bus.name)}:${info.address.toString(16)}`;
    this.location = `${info.bus.name}, address ${hex2(info.address)}`;

    // O original nao consegue ler o estado do device (`GetDeviceMode` devolve
    // 0 com um TODO ao lado). Entao assumimos Direct, como ele.
    const mode = FUSION2_MODES[FUSION2_DIRECT_MODE_INDEX]!;
    this.activeSpeed = mode.speed?.default ?? 0;
    this.activeBrightness = mode.brightness?.default ?? FUSION2_DEFAULT_BRIGHTNESS;

    this.ledColors = new Array<RGB>(FUSION2_SLOT_COUNT).fill({ r: 0, g: 0, b: 0 });
  }

  getActiveMode(): number {
    return this.activeMode;
  }

  setMode(modeIndex: number, options: SetModeOptions): void {
    const mode = FUSION2_MODES[modeIndex];
    if (!mode) {
      throw new Error(`modo ${modeIndex} nao existe no RGB Fusion 2.0`);
    }

    this.activeMode = modeIndex;
    this.activeSpeed = resolveSpeed(mode, options.speed);
    this.activeBrightness = resolveBrightness(mode, options.brightness);

    if (options.colors && options.colors.length > 0) {
      for (let i = 0; i < this.ledColors.length; i++) {
        this.ledColors[i] = options.colors[i % options.colors.length]!;
      }
    }

    // O modo vive DENTRO do slot de cada zona: trocar de modo e reescrever os
    // dez slots. No original quem faz isso e o proximo `DeviceUpdateLEDs`
    // (`DeviceUpdateMode` e vazio) — fazemos agora, para que a ordem nao
    // dependa de quem chama.
    this.pairSent.fill(false);
    this.fillAllSlots();
    this.writeAllPairs();
    this.apply();
  }

  updateLeds(colors: readonly RGB[]): void {
    const count = Math.min(colors.length, this.ledCount);
    for (let i = 0; i < count; i++) {
      this.ledColors[i] = colors[i]!;
    }
    this.fillAllSlots();
    this.writeAllPairs();
    this.apply();
  }

  updateZoneLeds(zoneIndex: number, colors: readonly RGB[]): void {
    if (zoneIndex < 0 || zoneIndex >= FUSION2_SLOT_COUNT) {
      throw new Error(`zona ${zoneIndex} nao existe no RGB Fusion 2.0`);
    }
    const color = colors[0];
    if (!color) return;

    this.ledColors[zoneIndex] = color;
    this.fillSlot(zoneIndex);
    this.writePair(zoneIndex >> 1, true);
    this.apply();
  }

  close(): void {
    // Nada a liberar.
  }

  /* ---------------------------------------------------------------- *
   * Montagem dos slots                                               *
   * ---------------------------------------------------------------- */

  private fillAllSlots(): void {
    for (let led = 0; led < FUSION2_SLOT_COUNT; led++) {
      this.fillSlot(led);
    }
  }

  /**
   * Monta o slot de uma zona: modo, cor e os parametros que aquele modo usa.
   *
   * Transcricao direta do `SetLEDEffect` do original, incluindo os valores que
   * o autor marcou como "nao faz nada, mas e sempre isso". Onde ele diz que
   * nao sabe, nao inventamos explicacao.
   */
  private fillSlot(led: number): void {
    const mode = FUSION2_MODES[this.activeMode]!;
    const color = this.ledColors[led] ?? { r: 0, g: 0, b: 0 };
    const speed = this.activeSpeed;
    const brightness = this.activeBrightness;

    const base = led * FUSION2_SLOT_SIZE;
    const slot = this.slotData;
    const set = (index: number, value: number): void => {
      slot[base + index] = value & 0xff;
    };

    set(FUSION2_IDX.MODE, mode.value);
    set(FUSION2_IDX.RED, toByte(color.r));
    set(FUSION2_IDX.GREEN, toByte(color.g));
    set(FUSION2_IDX.BLUE, toByte(color.b));
    set(FUSION2_IDX.BRIGHTNESS, FUSION2_DEFAULT_BRIGHTNESS);

    switch (mode.value) {
      case FUSION2_MODE_VALUE.PULSE:
        // Temporizador 1: tempo aceso. Temporizador 2: tempo apagado.
        set(FUSION2_IDX.TIMER_1_LSB, 0x20 * speed);
        set(FUSION2_IDX.TIMER_1_MSB, 0x03 * speed);
        set(FUSION2_IDX.TIMER_2_LSB, 0x20 * speed);
        set(FUSION2_IDX.TIMER_2_MSB, 0x03 * speed);
        break;

      case FUSION2_MODE_VALUE.DIGITAL_WAVE:
        set(FUSION2_IDX.TIMER_1_LSB, speed);
        set(FUSION2_IDX.TIMER_1_MSB, 0x00);
        set(FUSION2_IDX.BRIGHTNESS, brightness);
        break;

      case FUSION2_MODE_VALUE.DIGITAL_A:
        set(FUSION2_IDX.TIMER_1_LSB, speed);
        // Qualquer valor diferente de 0 no MSB atrasa o efeito.
        set(FUSION2_IDX.TIMER_1_MSB, 0x00);
        // Nao faz nada observavel, mas a utilidade da Gigabyte sempre manda 1.
        set(FUSION2_IDX.OPT_1, 0x01);
        break;

      case FUSION2_MODE_VALUE.DIGITAL_B:
        set(FUSION2_IDX.TIMER_1_LSB, speed);
        set(FUSION2_IDX.TIMER_1_MSB, 0x00);
        // Comprimento do rastro de luz; varia de 1 a 4 junto com a velocidade.
        set(FUSION2_IDX.OPT_1, 0x05 - Math.floor(speed / 60));
        break;

      case FUSION2_MODE_VALUE.DIGITAL_C:
        set(FUSION2_IDX.TIMER_1_LSB, speed);
        set(FUSION2_IDX.TIMER_1_MSB, 0x00);
        // Fixo em 4 no original, que anota: nao faz nada.
        set(FUSION2_IDX.OPT_1, 0x04);
        break;

      case FUSION2_MODE_VALUE.DIGITAL_D:
        set(FUSION2_IDX.TIMER_1_LSB, speed);
        set(FUSION2_IDX.TIMER_1_MSB, 0x00);
        set(FUSION2_IDX.OPT_1, 0x04);
        set(FUSION2_IDX.BRIGHTNESS, brightness);
        break;

      case FUSION2_MODE_VALUE.DIGITAL_E:
        set(FUSION2_IDX.TIMER_1_LSB, speed);
        set(FUSION2_IDX.TIMER_1_MSB, 0x00);
        // Mesma ideia do Digital B, com outro divisor; varia de 2 a 4.
        set(FUSION2_IDX.OPT_1, 0x05 - Math.floor(speed / 50));
        break;

      case FUSION2_MODE_VALUE.DIGITAL_F:
      case FUSION2_MODE_VALUE.DIGITAL_G:
        set(FUSION2_IDX.TIMER_1_LSB, speed);
        set(FUSION2_IDX.TIMER_1_MSB, 0x00);
        set(FUSION2_IDX.OPT_1, 0x04);
        set(FUSION2_IDX.BRIGHTNESS, brightness);
        break;

      case FUSION2_MODE_VALUE.COLOR_CYCLE:
        // Temporizador 1: tempo de um ciclo. So o MSB varia com a velocidade.
        set(FUSION2_IDX.TIMER_1_LSB, 0x00);
        set(FUSION2_IDX.TIMER_1_MSB, 0x03 * speed);
        // Quantas cores entram no ciclo (faixa valida 1..7).
        set(FUSION2_IDX.OPT_1, 0x07);
        // 0 = so cicla; 1 = cicla pulsando.
        set(FUSION2_IDX.OPT_2, 0x00);
        set(FUSION2_IDX.BRIGHTNESS, brightness);
        break;

      case FUSION2_MODE_VALUE.FLASHING:
        // Temporizador 1: tempo aceso; 2: intervalo; 3: tempo do ciclo. Todos
        // fixos — aqui a velocidade e o NUMERO de piscadas, em OPT_1.
        set(FUSION2_IDX.TIMER_1_LSB, 0x64);
        set(FUSION2_IDX.TIMER_1_MSB, 0x00);
        set(FUSION2_IDX.TIMER_2_LSB, 0xc8);
        set(FUSION2_IDX.TIMER_2_MSB, 0x00);
        set(FUSION2_IDX.TIMER_3_LSB, 0xd0);
        set(FUSION2_IDX.TIMER_3_MSB, 0x07);
        set(FUSION2_IDX.OPT_1, speed);
        break;

      default:
        // Static (o nosso "Direct") e os modos que o original nao parametriza:
        // so modo, cor e brilho padrao, que ja foram escritos acima.
        break;
    }
  }

  /* ---------------------------------------------------------------- *
   * Escrita                                                          *
   * ---------------------------------------------------------------- */

  /**
   * Escreve os cinco pares de slots.
   *
   * O original escreve DEZ blocos de 32 bytes por quadro — um por zona — e
   * cada bloco carrega o par inteiro, entao metade do trafego reescreve o que
   * o bloco anterior acabou de mandar. Aqui mandamos cada par uma vez.
   *
   * O resultado no fio e diferente; o resultado no device nao. Nada do que vai
   * para 0x20..0x28 acende nada: a luz muda apenas no `0x17 = 0x01FF`, que
   * continua sendo um so, no fim. Como os estados intermediarios nao sao
   * observaveis, a unica diferenca e metade do tempo de barramento — que numa
   * placa-mae, onde cada escrita e tambem uma gravacao em flash, nao e detalhe.
   */
  private writeAllPairs(): void {
    for (let pair = 0; pair < FUSION2_SLOT_COUNT / 2; pair++) {
      this.writePair(pair, false);
    }
  }

  private writePair(pair: number, force: boolean): void {
    const start = pair * FUSION2_BLOCK_SIZE;
    const block = this.slotData.subarray(start, start + FUSION2_BLOCK_SIZE);

    if (!force && this.pairSent[pair] === true) {
      let changed = false;
      for (let i = 0; i < FUSION2_BLOCK_SIZE; i++) {
        if (this.lastSent[start + i] !== block[i]) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
    }

    this.bus.writeBlockData(this.address, FUSION2_LED_START_ADDR + 2 * pair, block);
    sleepSync(WRITE_DELAY_MS);

    this.lastSent.set(block, start);
    this.pairSent[pair] = true;
  }

  private apply(): void {
    this.bus.writeWordData(this.address, FUSION2_APPLY_ADDR, FUSION2_ACTION_APPLY);
    sleepSync(WRITE_DELAY_MS);
  }
}

/* ------------------------------------------------------------------ *
 * Deteccao do Fusion 2.0 de placa-mae                                *
 * ------------------------------------------------------------------ */

/** Fabricante que o DMI reporta nas placas da Gigabyte. */
const GIGABYTE_DMI_VENDOR = 'gigabyte technology co., ltd.';

/**
 * Placas que o original lista como tendo o controlador em 0x68.
 *
 * A lista nao e conveniencia: e a unica identificacao que existe. O protocolo
 * nao tem registrador de assinatura, entao sem ela o driver estaria apostando
 * que qualquer coisa que responda em 0x68 aceita um bloco de 32 bytes.
 *
 * O aviso do original vale repetir: nao habilite para uma placa que usa o
 * controlador por USB. Sao protocolos diferentes no mesmo nome comercial.
 */
const FUSION2_SUPPORTED_BOARDS: readonly string[] = [
  'B450 AORUS ELITE',
  'B450 AORUS ELITE V2',
  'B450 AORUS M',
  'B450 AORUS PRO WIFI-CF',
  'B450 AORUS PRO-CF',
  'B450 AORUS PRO-CF4',
  'B450 I AORUS PRO WIFI-CF',
  'B450M DS3H-CF',
  'X299 DESIGNARE EX-CF',
  'X399 AORUS XTREME-CF',
  'X399 DESIGNARE EX-CF',
  'X470 AORUS GAMING 5 WIFI',
  'X470 AORUS GAMING 5 WIFI-CF',
  'X470 AORUS GAMING 7 WIFI-CF',
  'X470 AORUS GAMING 7 WIFI-50-CF',
  'X470 AORUS ULTRA GAMING',
  'X470 AORUS ULTRA GAMING-CF',
  'B360M AORUS Gaming 3-CF',
  'B360 AORUS GAMING 3 WIFI-CF',
  'Z370 AORUS Gaming 5-CF',
  'Z370 AORUS Ultra Gaming-CF',
];

/**
 * Identidade da placa, como o DMI a reporta.
 *
 * O original usa a `DMIInfo` do OpenRGB, que no Windows le a tabela SMBIOS. O
 * Windows copia esses mesmos campos para o registro em
 * `HKLM\HARDWARE\DESCRIPTION\System\BIOS`, que e legivel sem elevacao e sem
 * dependencia nova. Lemos de lá.
 *
 * O resultado e lembrado: a placa nao troca durante a execucao, e a deteccao
 * roda varias vezes.
 */
let cachedBoardIdentity: { vendor: string; product: string } | null = null;

function readBiosString(valueName: string): string {
  try {
    // Import tardio e dentro do try: se o ambiente nao tiver `reg.exe`, o
    // detector desiste em vez de derrubar o carregamento do modulo.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const out = execFileSync(
      'reg',
      ['query', 'HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS', '/v', valueName],
      { encoding: 'utf8', timeout: 4000, windowsHide: true },
    );
    const match = /REG_SZ\s+(.*)/.exec(out);
    return match?.[1]?.trim() ?? '';
  } catch {
    return '';
  }
}

function boardIdentity(): { vendor: string; product: string } {
  cachedBoardIdentity ??= {
    vendor: readBiosString('BaseBoardManufacturer'),
    product: readBiosString('BaseBoardProduct'),
  };
  return cachedBoardIdentity;
}

/**
 * A placa esta na lista?
 *
 * Comparacao sem diferenciar maiuscula de minuscula, ao contrario do original,
 * que compara string com string. A lista dele mistura "X470 AORUS ULTRA
 * GAMING" com "Z370 AORUS Ultra Gaming-CF", o que mostra que a caixa vem do
 * que cada BIOS resolveu gravar — e nao e um dado em que valha confiar.
 *
 * Exportada para o probe.
 */
export function isSupportedFusion2Board(product: string): boolean {
  const wanted = product.trim().toLowerCase();
  if (wanted.length === 0) return false;
  return FUSION2_SUPPORTED_BOARDS.some((board) => board.toLowerCase() === wanted);
}

export const gigabyteFusion2SmbusDetector: ControllerDetector = {
  name: 'Gigabyte RGB Fusion 2 SMBus',

  detect(ctx: DetectionContext): Controller[] {
    const { vendor, product } = boardIdentity();

    if (!vendor.trim().toLowerCase().startsWith('gigabyte')) {
      // Caminho normal em qualquer maquina que nao e Gigabyte; sem log para
      // nao poluir o diagnostico de todo mundo.
      return [];
    }

    if (!isSupportedFusion2Board(product)) {
      ctx.log(
        `[fusion2] placa "${product}" nao esta na lista de modelos com controlador em ` +
          `${hex2(FUSION2_ADDRESS)}. Se a sua placa usa o controlador por USB, este driver ` +
          'nao serve para ela.',
      );
      return [];
    }

    const found: Controller[] = [];

    for (const bus of ctx.smbus) {
      try {
        // Nao ha assinatura a conferir: o original tambem so verifica que
        // alguem responde. A identificacao real ja aconteceu no DMI.
        if (!bus.probe(FUSION2_ADDRESS)) continue;

        ctx.log(
          `[fusion2] ${bus.name}: RGB Fusion 2.0 assumido em ${hex2(FUSION2_ADDRESS)} ` +
            `para a placa "${product}"`,
        );

        found.push(
          new GigabyteFusion2SmbusController({
            bus,
            address: FUSION2_ADDRESS,
            boardName: product,
          }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.log(`[fusion2] ${bus.name}: falha na deteccao: ${message}`);
      }
    }

    return found;
  },
};

/* ================================================================== *
 * RGB Fusion 2.0 — memoria Aorus em 0x67                             *
 * ================================================================== */

const FUSION2_DRAM_ADDRESS = 0x67;

const FUSION2_DRAM_LED_START_ADDR = 0x20;
const FUSION2_DRAM_APPLY_ADDR = 0x28;
const FUSION2_DRAM_ACTION_APPLY = 0x0f;

/** Tamanho do pacote completo e do pacote curto do modo Direct. */
const FUSION2_DRAM_PACKET = 32;
const FUSION2_DRAM_PACKET_SHORT = 15;

/** Fixo em 6: o original diz que e o numero de LEDs de uma memoria Aorus. */
const FUSION2_DRAM_LED_COUNT = 6;

const FUSION2_DRAM_IDX = {
  /** Mascara de bits: quais LEDs este pacote afeta. */
  LED_EN_MASK: 0x00,
  MODE: 0x09,
  BRIGHTNESS: 0x0a,
  BLUE: 0x0c,
  GREEN: 0x0d,
  RED: 0x0e,
} as const;

/** Mascara com os 6 LEDs ligados. */
const FUSION2_DRAM_ALL_LEDS = 0x3f;

const FUSION2_DRAM_MODE_VALUE = {
  OFF: 0x00,
  STATIC: 0x01,
  PULSE: 0x02,
  FLASH: 0x03,
  /**
   * Nao existe no firmware. E o Pulse configurado para nao pulsar, que e o que
   * permite enderecar um LED por vez. Nunca vai ao fio.
   */
  DIRECT: 0xff,
} as const;

/**
 * Os quatro bytes que transformam Pulse em Direct.
 *
 * Vieram de engenharia reversa (o original credita uma conversa no Discord do
 * OpenRGB) e o que cada um significa nao esta documentado. Estao aqui com os
 * indices crus porque e assim que foram descobertos.
 */
const FUSION2_DRAM_DIRECT_PATCH: readonly (readonly [number, number])[] = [
  [16, 1],
  [22, 2],
  [29, 1],
  [30, 1],
];

const FUSION2_DRAM_BRIGHTNESS = { min: 0, max: 100, default: 100 } as const;

const FUSION2_DRAM_MODES: readonly ControllerMode[] = [
  {
    name: 'Direct',
    value: FUSION2_DRAM_MODE_VALUE.DIRECT,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    brightness: FUSION2_DRAM_BRIGHTNESS,
  },
  {
    name: 'Off',
    value: FUSION2_DRAM_MODE_VALUE.OFF,
    perLed: false,
    colorsMin: 0,
    colorsMax: 0,
  },
  {
    name: 'Static',
    value: FUSION2_DRAM_MODE_VALUE.STATIC,
    perLed: false,
    colorsMin: 1,
    colorsMax: 1,
    brightness: FUSION2_DRAM_BRIGHTNESS,
  },
];

const FUSION2_DRAM_DIRECT_MODE_INDEX = 0;

interface Fusion2DramInfo {
  bus: SmbusBus;
  address: number;
}

/** Exportada para o `scripts/probe-gigabyte.ts`. */
export class GigabyteFusion2DramController implements Controller {
  readonly id: string;
  readonly name = 'RGB Fusion 2 DRAM';
  readonly vendor = 'Gigabyte';
  readonly type = 'dram' as const;
  readonly location: string;
  readonly transport = 'smbus' as const;
  readonly version = '';
  readonly serial = '';

  readonly zones: readonly ControllerZone[] = [
    {
      name: 'DRAM',
      type: 'linear',
      ledCount: FUSION2_DRAM_LED_COUNT,
      ledsMin: FUSION2_DRAM_LED_COUNT,
      ledsMax: FUSION2_DRAM_LED_COUNT,
    },
  ];
  readonly modes: readonly ControllerMode[] = FUSION2_DRAM_MODES;
  readonly ledCount = FUSION2_DRAM_LED_COUNT;
  readonly ledNames: readonly string[] = Array.from(
    { length: FUSION2_DRAM_LED_COUNT },
    (_unused, i) => `DRAM LED ${i + 1}`,
  );
  readonly directModeIndex = FUSION2_DRAM_DIRECT_MODE_INDEX;

  /**
   * Nao sabemos. O protocolo nao tem comando de save, e o proprio original
   * otimiza o modo Direct para pacotes repetidos — o que sugere que ele nao
   * esperava custo por escrita. Mas "sugere" nao e "mediu", e nenhuma das duas
   * leituras foi feita em hardware.
   *
   * O contrato do projeto manda `true` na duvida, e a duvida e real aqui.
   */
  readonly writeWearRisk = true;

  private readonly bus: SmbusBus;
  private readonly address: number;

  /** O pacote de 32 bytes, mantido entre chamadas como no original. */
  private readonly packet = new Uint8Array(FUSION2_DRAM_PACKET);
  /**
   * Os bytes 15..31 do pacote ja foram escritos neste modo Direct?
   *
   * Depois do primeiro pacote completo, so os 15 primeiros bytes mudam, e o
   * firmware aceita um pacote curto. Trocar de modo invalida isso.
   */
  private directInitialized = false;

  private activeMode = FUSION2_DRAM_DIRECT_MODE_INDEX;
  private activeBrightness: number;
  private readonly ledColors: RGB[];
  /** Cor do modo, para os modos que nao sao por LED (Static). */
  private modeColor: RGB = { r: 0, g: 0, b: 0 };

  constructor(info: Fusion2DramInfo) {
    this.bus = info.bus;
    this.address = info.address;

    this.id = `gigabyte-fusion2-dram:${slug(info.bus.name)}:${info.address.toString(16)}`;
    this.location = `${info.bus.name}, address ${hex2(info.address)}`;

    // O original nao le o estado do device; comeca em Direct.
    this.activeBrightness = FUSION2_DRAM_BRIGHTNESS.default;
    this.ledColors = new Array<RGB>(FUSION2_DRAM_LED_COUNT).fill({ r: 0, g: 0, b: 0 });
  }

  getActiveMode(): number {
    return this.activeMode;
  }

  setMode(modeIndex: number, options: SetModeOptions): void {
    const mode = FUSION2_DRAM_MODES[modeIndex];
    if (!mode) {
      throw new Error(`modo ${modeIndex} nao existe na memoria RGB Fusion 2`);
    }

    this.activeMode = modeIndex;
    this.activeBrightness = resolveBrightness(mode, options.brightness);

    if (options.colors && options.colors.length > 0) {
      this.modeColor = options.colors[0]!;
      for (let i = 0; i < this.ledColors.length; i++) {
        this.ledColors[i] = options.colors[i % options.colors.length]!;
      }
    }

    // Trocar de modo zera o atalho do pacote curto: os bytes 15..31 do modo
    // Direct nao valem mais. O original faz o mesmo, dentro do `SetLEDEffect`.
    this.directInitialized = false;

    this.writeMode();
  }

  updateLeds(colors: readonly RGB[]): void {
    const count = Math.min(colors.length, this.ledCount);
    for (let i = 0; i < count; i++) {
      this.ledColors[i] = colors[i]!;
    }
    this.writeMode();
  }

  updateZoneLeds(zoneIndex: number, colors: readonly RGB[]): void {
    if (zoneIndex !== 0) {
      throw new Error(`zona ${zoneIndex} nao existe na memoria RGB Fusion 2`);
    }
    this.updateLeds(colors);
  }

  close(): void {
    // Nada a liberar.
  }

  /* ---------------------------------------------------------------- *
   * Programacao do device                                            *
   * ---------------------------------------------------------------- */

  /**
   * Manda o estado atual ao device.
   *
   * No modo Direct, um pacote por LED — e a mascara que diz qual. Nos outros,
   * um pacote so com todos os LEDs na mascara, como no original, que sai do
   * laco depois do primeiro.
   */
  private writeMode(): void {
    const mode = FUSION2_DRAM_MODES[this.activeMode]!;

    if (mode.value === FUSION2_DRAM_MODE_VALUE.DIRECT) {
      for (let led = 0; led < this.ledCount; led++) {
        this.sendEffect(led, mode.value, this.ledColors[led] ?? { r: 0, g: 0, b: 0 });
      }
      return;
    }

    // Off nao tem cor nenhuma: no original a cor sai como 0 porque o modo nao
    // guarda paleta. Static usa a cor do modo.
    const color =
      mode.value === FUSION2_DRAM_MODE_VALUE.OFF ? { r: 0, g: 0, b: 0 } : this.modeColor;

    this.sendEffect(0, mode.value, color);
  }

  private sendEffect(led: number, modeValue: number, color: RGB): void {
    let truncate = false;
    let wireMode = modeValue;

    if (modeValue === FUSION2_DRAM_MODE_VALUE.DIRECT) {
      this.packet[FUSION2_DRAM_IDX.LED_EN_MASK] = (1 << led) & 0xff;

      for (const [index, value] of FUSION2_DRAM_DIRECT_PATCH) {
        this.packet[index] = value;
      }

      truncate = this.directInitialized;
      this.directInitialized = true;

      wireMode = FUSION2_DRAM_MODE_VALUE.PULSE;
    } else {
      this.packet[FUSION2_DRAM_IDX.LED_EN_MASK] = FUSION2_DRAM_ALL_LEDS;
      this.directInitialized = false;
    }

    this.packet[FUSION2_DRAM_IDX.MODE] = wireMode & 0xff;
    this.packet[FUSION2_DRAM_IDX.BRIGHTNESS] = toByte(this.activeBrightness);
    this.packet[FUSION2_DRAM_IDX.RED] = toByte(color.r);
    this.packet[FUSION2_DRAM_IDX.GREEN] = toByte(color.g);
    this.packet[FUSION2_DRAM_IDX.BLUE] = toByte(color.b);

    const length = truncate ? FUSION2_DRAM_PACKET_SHORT : FUSION2_DRAM_PACKET;
    this.bus.writeBlockData(
      this.address,
      FUSION2_DRAM_LED_START_ADDR,
      this.packet.subarray(0, length),
    );
    sleepSync(WRITE_DELAY_MS);

    this.bus.writeByteData(this.address, FUSION2_DRAM_APPLY_ADDR, FUSION2_DRAM_ACTION_APPLY);
    sleepSync(WRITE_DELAY_MS);
  }
}

/* ------------------------------------------------------------------ *
 * Deteccao da memoria Fusion 2.0                                     *
 * ------------------------------------------------------------------ */

/** Registrador que o original escreve antes de ler a identificacao. */
const FUSION2_DRAM_REG_UNLOCK = 0xe1;
const FUSION2_DRAM_UNLOCK_VALUE = 0x01;
/** Leitura de palavra: identificacao do controlador. */
const FUSION2_DRAM_REG_ID = 0xed;
const FUSION2_DRAM_ID = 0x3282;
/** Leitura de palavra: versao (o original nao diz de que). */
const FUSION2_DRAM_REG_VERSION = 0xeb;
const FUSION2_DRAM_VERSION = 0x0800;

/**
 * Assinatura da memoria Aorus: 0xED devolve 0x3282 e 0xEB devolve 0x0800.
 *
 * A escrita em 0xE1 destranca essa janela de leitura; sem ela os dois
 * registradores nao respondem o que se espera. Ela vem DEPOIS do `probe`, que
 * e so leitura: nao escrevemos num endereco de onde nada respondeu.
 *
 * 0x67 esta fora da faixa do SPD (0x50-0x57), entao nenhuma destas transacoes
 * encosta na EEPROM das memorias.
 */
function testFusion2Dram(bus: SmbusBus, log: (msg: string) => void): boolean {
  if (!bus.probe(FUSION2_DRAM_ADDRESS)) return false;

  try {
    bus.writeByteData(FUSION2_DRAM_ADDRESS, FUSION2_DRAM_REG_UNLOCK, FUSION2_DRAM_UNLOCK_VALUE);
    sleepSync(WRITE_DELAY_MS);

    const id = bus.readWordData(FUSION2_DRAM_ADDRESS, FUSION2_DRAM_REG_ID);
    if (id !== FUSION2_DRAM_ID) {
      log(
        `[fusion2-dram] ${bus.name}: 0xED devolveu 0x${id.toString(16)} em vez de ` +
          `0x${FUSION2_DRAM_ID.toString(16)}; nao e uma memoria Aorus`,
      );
      return false;
    }

    const version = bus.readWordData(FUSION2_DRAM_ADDRESS, FUSION2_DRAM_REG_VERSION);
    if (version !== FUSION2_DRAM_VERSION) {
      log(
        `[fusion2-dram] ${bus.name}: 0xEB devolveu 0x${version.toString(16)} em vez de ` +
          `0x${FUSION2_DRAM_VERSION.toString(16)}; versao nao suportada`,
      );
      return false;
    }

    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[fusion2-dram] ${bus.name}: assinatura ilegivel em 0x67: ${message}`);
    return false;
  }
}

export const gigabyteFusion2DramDetector: ControllerDetector = {
  name: 'Gigabyte RGB Fusion 2 DRAM',

  detect(ctx: DetectionContext): Controller[] {
    const found: Controller[] = [];

    for (const bus of ctx.smbus) {
      try {
        if (!testFusion2Dram(bus, ctx.log)) continue;

        ctx.log(
          `[fusion2-dram] ${bus.name}: memoria RGB Fusion 2 confirmada em ` +
            hex2(FUSION2_DRAM_ADDRESS),
        );

        found.push(
          new GigabyteFusion2DramController({ bus, address: FUSION2_DRAM_ADDRESS }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.log(`[fusion2-dram] ${bus.name}: falha na deteccao: ${message}`);
      }
    }

    return found;
  },
};
