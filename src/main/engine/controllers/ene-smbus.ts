/*
 * Lumen — GPL-2.0-or-later. Veja LICENSE.
 *
 * Driver portado do OpenRGB (GPL-2.0-or-later), release_1.1:
 *   Controllers/ENESMBusController/ENESMBusController.{h,cpp}
 *   Controllers/ENESMBusController/ENESMBusControllerDetect.cpp
 *   Controllers/ENESMBusController/RGBController_ENESMBus.{h,cpp}
 *   Controllers/ENESMBusController/ENESMBusInterface/ENESMBusInterface_i2c_smbus.cpp
 * Autor original: Adam Honse (CalcProgrammer1).
 */

/**
 * ENE / ASUS Aura sobre SMBus — placa-mae e memoria.
 *
 * O mesmo silicio (ENE, antiga ITE/ENE Technology) aparece como controlador de
 * iluminacao nas placas ASUS Aura e em varios pentes de memoria RGB (G.Skill
 * Trident Z, T-Force Delta, GeIL Super Luce). Protocolo identico; o que muda e
 * o endereco, o nome que o firmware se da e a tabela de configuracao.
 *
 * **O device nao e um dispositivo SMBus de registradores rasos.** Ele tem um
 * espaco de registradores de 16 bits, alcancado por um seletor:
 *
 *   escreve word em 0x00   seleciona o registrador (byte ALTO primeiro no fio)
 *   le    byte  de  0x81   le o registrador selecionado
 *   escreve byte em 0x01   escreve no registrador selecionado
 *   escreve bloco em 0x03  escreve varios bytes a partir do selecionado
 *
 * A palavra do seletor vai trocada: `((reg << 8) & 0xFF00) | ((reg >> 8) & 0xFF)`.
 * Como `writeWordData` coloca o byte baixo da palavra primeiro no fio, o
 * resultado e o registrador em big-endian — byte alto, byte baixo. A troca
 * parece redundante e nao e: ela existe justamente para cancelar a ordem
 * little-endian da transacao SMBus.
 *
 * Mapa de registradores (16 bits):
 *
 *   0x1000  string de identificacao, 16 bytes ("AUMA0-E6K5-0106", ...)
 *   0x1030  se aqui estiver "Micron", NAO e um device nosso — e um SPD
 *   0x1C00  tabela de configuracao, 64 bytes (contagem de LED e canais)
 *   0x8000  cores do modo Direct, 15 bytes (geracao 1)
 *   0x8010  cores dos efeitos internos, 15 bytes (geracao 1)
 *   0x8020  liga/desliga o "Direct Access"
 *   0x8021  modo
 *   0x8022  velocidade
 *   0x8023  direcao
 *   0x80A0  0x01 aplica as mudancas; 0xAA GRAVA NA FLASH
 *   0x80F8  indice de slot (so memoria) — usado no remapeamento
 *   0x80F9  endereco I2C (so memoria) — usado no remapeamento
 *   0x8100  cores do modo Direct, 30 bytes (geracao 2)
 *   0x8160  cores dos efeitos internos, 30 bytes (geracao 2)
 *
 * **A ordem das cores no fio e R, B, G.** Nao e engano de transcricao: esta
 * assim no original (`unsigned char colors[3] = { red, blue, green }`) e os
 * getters confirmam — verde esta em `+2`, azul em `+1`.
 *
 * **Bloco de no maximo 3 bytes.** `GetMaxBlock()` devolve 3 para a interface
 * i2c_smbus, ou seja um LED por transacao de bloco, cada uma precedida pelo
 * seletor. Um quadro custa duas transacoes por LED.
 *
 * ## Duas assinaturas, e por que as duas importam
 *
 * O endereco sozinho nao identifica nada: 0x40, 0x4E e 0x4F (placa-mae) e
 * 0x70-0x77, 0x4F, 0x66, 0x67, 0x39-0x3D (memoria) sao enderecos comuns de
 * SMBus, onde pode morar sensor, EEPROM ou controlador de outro fabricante.
 * O original cobra duas provas, e nos cobramos as mesmas:
 *
 *  1. **Faixa 0xA0-0xAF.** Ler o registrador `i` nessa faixa tem que devolver
 *     `i - 0xA0` — dezesseis leituras, dezesseis valores previstos. E a
 *     impressao digital do ENE e nao custa nenhuma escrita.
 *  2. **String de identificacao em 0x1000.** Se ela nao for uma das conhecidas,
 *     o original zera a contagem de LEDs e o device nao e registrado. Isso
 *     protege de operar um ENE de outra geracao com o mapa errado.
 *
 * E um gate negativo: se "Micron" aparecer em 0x1030, e um SPD de memoria
 * Micron respondendo por acidente, e a gente sai de perto.
 *
 * O OpenRGB tem ainda um terceiro filtro que aqui nao da para reproduzir: ele
 * exige que o subsystem vendor PCI do controlador SMBus seja ASUS. O
 * `SmbusBus` do Lumen nao expoe IDs PCI. Perdido esse filtro, as duas
 * assinaturas acima carregam o peso todo — e a primeira delas e so leitura,
 * entao chegamos a escrever apenas em quem ja provou ser ENE.
 *
 * ## A faixa do SPD
 *
 * Nenhum endereco desta familia cai em 0x50-0x57, nem os de memoria: o ENE de
 * DRAM responde em 0x77 e e remapeado para 0x70-0x77 / 0x4F / 0x66 / 0x67 /
 * 0x39-0x3D. Ainda assim este arquivo tem a sua propria guarda
 * (`assertNotSpd`), chamada antes de cada escrita. A guarda do transporte
 * existe, mas a regra do projeto e nao depender dela para estar correto — e o
 * remapeamento aqui calcula enderecos, e codigo que calcula endereco e
 * exatamente o que precisa de uma asserção perto de onde calcula.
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
 * Protocolo                                                          *
 * ------------------------------------------------------------------ */

/** Comandos SMBus que formam o acesso ao espaco de registradores do ENE. */
const ENE_CMD = {
  /** Seletor de registrador: recebe a palavra de 16 bits trocada. */
  SELECT: 0x00,
  /** Escreve um byte no registrador selecionado. */
  WRITE: 0x01,
  /** Escreve um bloco a partir do registrador selecionado. */
  WRITE_BLOCK: 0x03,
  /** Le um byte do registrador selecionado. */
  READ: 0x81,
} as const;

const ENE_REG = {
  DEVICE_NAME: 0x1000,
  MICRON_CHECK: 0x1030,
  CONFIG_TABLE: 0x1c00,
  COLORS_DIRECT: 0x8000,
  COLORS_EFFECT: 0x8010,
  DIRECT: 0x8020,
  MODE: 0x8021,
  SPEED: 0x8022,
  DIRECTION: 0x8023,
  APPLY: 0x80a0,
  SLOT_INDEX: 0x80f8,
  I2C_ADDRESS: 0x80f9,
  COLORS_DIRECT_V2: 0x8100,
  COLORS_EFFECT_V2: 0x8160,
} as const;

/** Valor que manda o firmware aplicar o que foi escrito. Nao grava flash. */
const ENE_APPLY_VAL = 0x01;

/** Valor que manda o firmware GRAVAR NA FLASH. Desgasta: so a pedido. */
const ENE_SAVE_VAL = 0xaa;

/** Quantas zonas a tabela de configuracao descreve. */
const ENE_NUM_ZONES = 8;

/** Maximo que a interface i2c_smbus do original manda por bloco. */
const ENE_MAX_BLOCK = 3;

/** Deslocamentos dentro da tabela de configuracao de 64 bytes. */
const CONFIG = {
  /** Contagem total de LEDs. */
  LED_COUNT: 0x02,
  /** Contagem por zona: `LED_COUNT_ZONE + indice`. */
  LED_COUNT_ZONE: 0x03,
  /** Primeiro byte de canal, geracao 1. */
  CHANNEL_V1: 0x13,
  /** Primeiro byte de canal, geracao 2. */
  CHANNEL_V2: 0x1b,
} as const;

const ENE_MODE = {
  OFF: 0,
  STATIC: 1,
  BREATHING: 2,
  FLASHING: 3,
  SPECTRUM_CYCLE: 4,
  RAINBOW: 5,
  SPECTRUM_CYCLE_BREATHING: 6,
  CHASE_FADE: 7,
  SPECTRUM_CYCLE_CHASE_FADE: 8,
  CHASE: 9,
  SPECTRUM_CYCLE_CHASE: 10,
  SPECTRUM_CYCLE_WAVE: 11,
  CHASE_RAINBOW_PULSE: 12,
  RANDOM_FLICKER: 13,
  DOUBLE_FADE: 14,
} as const;

/**
 * Valor do modo Direct.
 *
 * Nao e um modo do firmware: o original usa 0xFFFF como sentinela e, em vez de
 * escrever em 0x8021, liga o bit de "Direct Access" em 0x8020.
 */
const MODE_VALUE_DIRECT = 0xffff;

/** 0x04 e o mais LENTO e 0x00 o mais RAPIDO. Numeros crus do original. */
const SPEED = { min: 0x04, max: 0x00, default: 0x02 } as const;

const DIRECTION_FORWARD = 0x0;
const DIRECTION_REVERSE = 0x1;

/** `directions[0]` = esquerda (forward), `directions[1]` = direita (reverse). */
const DIRECTIONS = ['Left', 'Right'] as const;
const DIR_LEFT = 0;
const DIR_RIGHT = 1;

/** IDs de canal da tabela de configuracao -> nome da zona. */
const CHANNEL_NAMES = new Map<number, string>([
  [0x05, 'DRAM'],
  [0x0e, 'DRAM'],
  [0x82, 'Center'],
  [0x83, 'Center'],
  [0x84, 'Audio'],
  [0x85, 'Back I/O'],
  [0x86, 'RGB Header'],
  [0x87, 'RGB Header 2'],
  [0x88, 'Backplate'],
  [0x8a, 'DRAM'],
  [0x8b, 'PCIe'],
  [0x91, 'RGB Header'],
]);

const CHANNEL_UNKNOWN = 'Unknown';

/**
 * Canal cuja presenca indica suporte ao modo 14 (Double Fade).
 *
 * O original so o conhece em modulos de memoria que expoem a zona "DRAM 3".
 */
const CHANNEL_DRAM_3 = 0x0e;

/** Enderecos de placa-mae ASUS Aura. */
const AURA_MOBO_ADDRESSES: readonly number[] = [0x40, 0x4e, 0x4f];

/**
 * Enderecos para onde os modulos de memoria ENE sao remapeados.
 *
 * A ordem e a do original: ela determina qual slot recebe qual endereco, e
 * trocar a ordem trocaria a identidade dos devices entre reinicios.
 */
const ENE_RAM_ADDRESSES: readonly number[] = [
  0x70, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77, 0x4f, 0x66, 0x67, 0x39, 0x3a, 0x3b, 0x3c, 0x3d,
];

/** Endereco em que todo modulo ENE responde antes do remapeamento. */
const ENE_RAM_BASE_ADDRESS = 0x77;

/** Quantos slots de memoria o remapeamento percorre. */
const ENE_RAM_MAX_SLOTS = 8;

/** Pausa que o original usa entre testes de endereco na deteccao. */
const DETECT_DELAY_MS = 1;

/* ------------------------------------------------------------------ *
 * Variantes                                                          *
 * ------------------------------------------------------------------ */

/**
 * Uma geracao de firmware do ENE.
 *
 * A string em 0x1000 decide qual mapa usar. String desconhecida nao e um
 * device "com valores padrao": o original zera a contagem de LEDs e NAO
 * registra o controlador, porque operar com o mapa errado escreve em
 * registradores que podem nao ser de cor.
 */
interface EneVariant {
  /** Exatamente a string que o firmware devolve em 0x1000. */
  readonly signature: string;
  readonly directReg: number;
  readonly effectReg: number;
  /** Primeiro byte de canal na tabela de configuracao. */
  readonly channelCfg: number;
  readonly type: 'motherboard' | 'dram';
  readonly label: string;
}

/**
 * Variantes de placa-mae e de memoria.
 *
 * O original tem, no mesmo lugar, as variantes de GPU (AUMA0-E6K5-0107, 1107,
 * 1110, 1111, 1113, 1114, 0008), do ROG Arion (SSD externo, via USB) e do XPG
 * Spectrix S40G (via NVMe). Nenhuma delas fala SMBus: ficam de fora desta
 * familia de proposito, nao por esquecimento.
 */
const VARIANTS: readonly EneVariant[] = [
  {
    signature: 'LED-0116',
    directReg: ENE_REG.COLORS_DIRECT,
    effectReg: ENE_REG.COLORS_EFFECT,
    channelCfg: CONFIG.CHANNEL_V1,
    type: 'motherboard',
    label: 'ENE geracao 1 (placa-mae)',
  },
  {
    signature: 'AUMA0-E8K4-0101',
    directReg: ENE_REG.COLORS_DIRECT,
    effectReg: ENE_REG.COLORS_EFFECT,
    channelCfg: CONFIG.CHANNEL_V1,
    type: 'motherboard',
    label: 'ENE geracao 1 (placa-mae)',
  },
  {
    signature: 'AUMA0-E6K5-0104',
    directReg: ENE_REG.COLORS_DIRECT_V2,
    effectReg: ENE_REG.COLORS_EFFECT_V2,
    channelCfg: CONFIG.CHANNEL_V2,
    type: 'motherboard',
    label: 'ENE geracao 2 (placa-mae)',
  },
  {
    signature: 'AUMA0-E6K5-0105',
    directReg: ENE_REG.COLORS_DIRECT_V2,
    effectReg: ENE_REG.COLORS_EFFECT_V2,
    channelCfg: CONFIG.CHANNEL_V2,
    type: 'motherboard',
    label: 'ENE geracao 2 (placa-mae)',
  },
  {
    signature: 'AUMA0-E6K5-0106',
    directReg: ENE_REG.COLORS_DIRECT_V2,
    effectReg: ENE_REG.COLORS_EFFECT_V2,
    channelCfg: CONFIG.CHANNEL_V2,
    type: 'motherboard',
    label: 'ENE geracao 2 (placa-mae)',
  },
  {
    signature: 'DIMM_LED-0102',
    directReg: ENE_REG.COLORS_DIRECT,
    effectReg: ENE_REG.COLORS_EFFECT,
    channelCfg: CONFIG.CHANNEL_V1,
    type: 'dram',
    label: 'ENE geracao 1 (memoria)',
  },
  {
    signature: 'DIMM_LED-0103',
    directReg: ENE_REG.COLORS_DIRECT,
    effectReg: ENE_REG.COLORS_EFFECT,
    channelCfg: CONFIG.CHANNEL_V1,
    type: 'dram',
    label: 'ENE geracao 1 (memoria)',
  },
  {
    // Geracao 2 de memoria com registradores V2 mas canais na posicao V1 —
    // esta assim no original, nao e inconsistencia de transcricao.
    signature: 'AUDA0-E6K5-0101',
    directReg: ENE_REG.COLORS_DIRECT_V2,
    effectReg: ENE_REG.COLORS_EFFECT_V2,
    channelCfg: CONFIG.CHANNEL_V1,
    type: 'dram',
    label: 'ENE geracao 2 (memoria)',
  },
];

export function findVariant(signature: string): EneVariant | null {
  return VARIANTS.find((v) => v.signature === signature) ?? null;
}

/* ------------------------------------------------------------------ *
 * Modos                                                              *
 * ------------------------------------------------------------------ */

interface EneModeSpec extends ControllerMode {
  /** Modos de cor aleatoria trocam o valor do fio por este, quando existe. */
  readonly spectrumVariant?: number;
}

/**
 * Tabela de modos, na ordem do original.
 *
 * Tres modos do enum do firmware nao aparecem aqui porque o original tambem
 * nao os expoe: 11 (Spectrum Cycle Wave) e 12 (Chase Rainbow Pulse) nunca
 * entram na lista, e 6, 8 e 10 sao alcancados so quando o usuario escolhe
 * "cores aleatorias" num modo colorido — o original troca o valor na hora de
 * escrever. O Lumen nao tem o conceito de "cor aleatoria" em `ControllerMode`,
 * entao esses tres ficam registrados em `spectrumVariant` e documentados, sem
 * caminho de UI. Nada se perde do que o firmware faz; perde-se um atalho.
 */
const BASE_MODES: readonly EneModeSpec[] = [
  {
    name: 'Direct',
    value: MODE_VALUE_DIRECT,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
  },
  { name: 'Off', value: ENE_MODE.OFF, perLed: false, colorsMin: 0, colorsMax: 0 },
  { name: 'Static', value: ENE_MODE.STATIC, perLed: true, colorsMin: 0, colorsMax: 0 },
  {
    name: 'Breathing',
    value: ENE_MODE.BREATHING,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: SPEED,
    spectrumVariant: ENE_MODE.SPECTRUM_CYCLE_BREATHING,
  },
  {
    name: 'Flashing',
    value: ENE_MODE.FLASHING,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: SPEED,
  },
  {
    name: 'Spectrum Cycle',
    value: ENE_MODE.SPECTRUM_CYCLE,
    perLed: false,
    colorsMin: 0,
    colorsMax: 0,
    speed: SPEED,
  },
  {
    name: 'Rainbow',
    value: ENE_MODE.RAINBOW,
    perLed: false,
    colorsMin: 0,
    colorsMax: 0,
    speed: SPEED,
    directions: DIRECTIONS,
  },
  {
    name: 'Chase Fade',
    value: ENE_MODE.CHASE_FADE,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: SPEED,
    directions: DIRECTIONS,
    spectrumVariant: ENE_MODE.SPECTRUM_CYCLE_CHASE_FADE,
  },
  {
    name: 'Chase',
    value: ENE_MODE.CHASE,
    perLed: true,
    colorsMin: 0,
    colorsMax: 0,
    speed: SPEED,
    directions: DIRECTIONS,
    spectrumVariant: ENE_MODE.SPECTRUM_CYCLE_CHASE,
  },
  {
    name: 'Random Flicker',
    value: ENE_MODE.RANDOM_FLICKER,
    perLed: false,
    colorsMin: 0,
    colorsMax: 0,
    speed: SPEED,
  },
];

/** Double Fade so existe onde a zona "DRAM 3" aparece na configuracao. */
const MODE_DOUBLE_FADE: EneModeSpec = {
  name: 'Double Fade',
  value: ENE_MODE.DOUBLE_FADE,
  perLed: false,
  colorsMin: 0,
  colorsMax: 0,
  speed: SPEED,
};

function modesFor(supportsMode14: boolean): readonly EneModeSpec[] {
  return supportsMode14 ? [...BASE_MODES, MODE_DOUBLE_FADE] : BASE_MODES;
}

/* ------------------------------------------------------------------ *
 * Utilitarios                                                        *
 * ------------------------------------------------------------------ */

function toByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value) & 0xff;
}

/** Clampeia respeitando faixas invertidas (`min > max`, como a velocidade). */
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

/** Repete a paleta ate cobrir todos os LEDs. */
function expandColors(colors: readonly RGB[], count: number): RGB[] {
  const out: RGB[] = new Array<RGB>(count);
  for (let i = 0; i < count; i++) {
    out[i] = colors[i % colors.length]!;
  }
  return out;
}

/** Texto terminado em NUL, como o original le com `strcmp`. */
function cString(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  const used = end >= 0 ? bytes.subarray(0, end) : bytes;
  return String.fromCharCode(...used);
}

/**
 * Palavra do seletor de registrador.
 *
 * `((reg << 8) & 0xFF00) | ((reg >> 8) & 0x00FF)` — identico ao original. A
 * troca cancela a ordem little-endian do `write_word_data`, de modo que o fio
 * veja o byte alto do registrador primeiro.
 */
export function selectorWord(reg: number): number {
  return ((reg << 8) & 0xff00) | ((reg >> 8) & 0x00ff);
}

/* ------------------------------------------------------------------ *
 * Guarda do SPD                                                      *
 * ------------------------------------------------------------------ */

const SPD_ADDR_MIN = 0x50;
const SPD_ADDR_MAX = 0x57;

/**
 * Recusa qualquer escrita na faixa do SPD.
 *
 * Nenhum endereco desta familia cai ali, e o transporte tambem bloqueia. Esta
 * guarda existe porque o remapeamento de memoria CALCULA enderecos a partir de
 * uma lista, e um indice errado numa lista e o tipo de erro que chega ao
 * barramento. Barato de verificar, impossivel de desfazer se passar.
 */
function assertNotSpd(address: number): void {
  if (address >= SPD_ADDR_MIN && address <= SPD_ADDR_MAX) {
    throw new Error(
      `[ene] escrita recusada em ${hex2(address)}: a faixa 0x50-0x57 e o SPD da memoria. ` +
        'Nenhum controlador ENE mora ali.',
    );
  }
}

/* ------------------------------------------------------------------ *
 * Acesso ao espaco de registradores                                  *
 * ------------------------------------------------------------------ */

/**
 * Um device ENE num endereco SMBus.
 *
 * Nao sabe nada sobre cores ou zonas: so traduz "registrador de 16 bits" para
 * as quatro transacoes SMBus que o ENE entende.
 */
export class EneDevice {
  constructor(
    private readonly bus: SmbusBus,
    readonly address: number,
  ) {}

  get busName(): string {
    return this.bus.name;
  }

  /** Seleciona o registrador. Toda operacao comeca por aqui. */
  private select(reg: number): void {
    assertNotSpd(this.address);
    this.bus.writeWordData(this.address, ENE_CMD.SELECT, selectorWord(reg));
  }

  read(reg: number): number {
    this.select(reg);
    return this.bus.readByteData(this.address, ENE_CMD.READ);
  }

  /**
   * Le `count` registradores consecutivos.
   *
   * Uma selecao por byte, como o original: ele le a string de identificacao e a
   * tabela de configuracao com 16 e 64 chamadas separadas de `ENERegisterRead`.
   * Nao ha leitura de bloco neste protocolo.
   */
  readBytes(reg: number, count: number): Uint8Array {
    const out = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = this.read(reg + i) & 0xff;
    }
    return out;
  }

  write(reg: number, value: number): void {
    assertNotSpd(this.address);
    this.select(reg);
    this.bus.writeByteData(this.address, ENE_CMD.WRITE, value & 0xff);
  }

  /**
   * Escreve um bloco a partir de `reg`.
   *
   * O original cai para escritas byte a byte em 0x01 quando o bloco falha —
   * mesma transacao do ponto de vista do firmware, que incrementa o
   * registrador selecionado a cada escrita. Mantemos o fallback: ha
   * controladores SMBus que simplesmente nao fazem bloco.
   */
  writeBlock(reg: number, data: Uint8Array): void {
    assertNotSpd(this.address);
    this.select(reg);

    try {
      this.bus.writeBlockData(this.address, ENE_CMD.WRITE_BLOCK, data);
    } catch {
      for (const byte of data) {
        this.bus.writeByteData(this.address, ENE_CMD.WRITE, byte & 0xff);
      }
    }
  }

  /**
   * Alguem respondendo neste endereco?
   *
   * Somente leitura, e na mesma ordem do original: `read_byte` primeiro, e
   * `read_byte_data(0x00)` como alternativa — ha controladores SMBus que nao
   * implementam a primeira forma.
   */
  present(): boolean {
    try {
      this.bus.readByte(this.address);
      return true;
    } catch {
      // Segue para a segunda forma.
    }

    try {
      this.bus.readByteData(this.address, 0x00);
      return true;
    } catch {
      return false;
    }
  }
}

/* ------------------------------------------------------------------ *
 * Controller                                                         *
 * ------------------------------------------------------------------ */

/** Tudo que a deteccao descobriu; o construtor nao faz IO. */
interface EneInfo {
  device: EneDevice;
  variant: EneVariant;
  /** String crua de 0x1000, usada como `version`. */
  signature: string;
  /** Tabela de configuracao de 64 bytes, crua. */
  configTable: Uint8Array;
  /** Nome amigavel para a UI. */
  name: string;
  /** Modo lido do device na deteccao, em valor de fio (ou 0xFFFF se Direct). */
  activeModeValue: number;
  activeSpeed: number;
  activeDirection: number;
}

/** Zona montada a partir da tabela de configuracao. */
interface BuiltZone extends ControllerZone {
  /** Primeiro indice global de LED desta zona. */
  offset: number;
}

/**
 * Monta as zonas a partir da tabela de configuracao.
 *
 * Zonas de mesmo nome sao fundidas somando as contagens — e o que o original
 * faz, e e o que faz as duas entradas "Center" (0x82 e 0x83) e os dois "RGB
 * Header" (0x86 e 0x91) virarem uma zona so.
 */
export function buildZones(
  configTable: Uint8Array,
  channelCfg: number,
): { zones: BuiltZone[]; ledNames: string[] } {
  const zones: BuiltZone[] = [];

  for (let cfgZone = 0; cfgZone < ENE_NUM_ZONES; cfgZone++) {
    const ledsInZone = configTable[CONFIG.LED_COUNT_ZONE + cfgZone] ?? 0;
    if (ledsInZone <= 0) continue;

    const channel = configTable[channelCfg + cfgZone] ?? 0;
    const name = CHANNEL_NAMES.get(channel) ?? CHANNEL_UNKNOWN;

    const existing = zones.find((z) => z.name === name);
    if (existing) {
      existing.ledCount += ledsInZone;
    } else {
      zones.push({ name, type: 'single', ledCount: ledsInZone, offset: 0 });
    }
  }

  const ledNames: string[] = [];
  for (const zone of zones) {
    zone.type = zone.ledCount > 1 ? 'linear' : 'single';
    zone.ledsMin = zone.ledCount;
    zone.ledsMax = zone.ledCount;
    zone.offset = ledNames.length;

    for (let i = 0; i < zone.ledCount; i++) {
      ledNames.push(`${zone.name} LED ${i + 1}`);
    }
  }

  return { zones, ledNames };
}

/** A zona "DRAM 3" na configuracao e o que habilita o modo 14. */
export function supportsMode14(configTable: Uint8Array, channelCfg: number): boolean {
  for (let cfgZone = 0; cfgZone < ENE_NUM_ZONES; cfgZone++) {
    if (configTable[channelCfg + cfgZone] === CHANNEL_DRAM_3) return true;
  }
  return false;
}

class EneSmbusController implements Controller {
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  readonly type: 'motherboard' | 'dram';
  readonly location: string;
  /** ENE por SMBus: barramento lento, compartilhado com o SPD. */
  readonly transport = 'smbus' as const;
  readonly version: string;
  readonly serial = '';

  readonly zones: readonly ControllerZone[];
  readonly modes: readonly ControllerMode[];
  readonly ledCount: number;
  readonly ledNames: readonly string[];
  /** Direct e o primeiro modo da tabela e o unico que nao passa por 0x8021. */
  readonly directModeIndex = 0;

  /**
   * O ENE **nao** autossalva.
   *
   * Ele tem dois valores distintos no mesmo registrador 0x80A0: 0x01 aplica na
   * RAM do controlador e 0xAA grava na flash. O OpenRGB inclusive esconde o
   * 0xAA atras de uma opcao de configuracao, justamente porque desgasta. Entao
   * escrever cor aqui nao custa ciclo de flash, e efeitos em software podem
   * rodar na taxa que o barramento aguentar.
   */
  readonly writeWearRisk = false;

  private readonly device: EneDevice;
  private readonly variant: EneVariant;
  private readonly builtZones: readonly BuiltZone[];

  private activeMode: number;
  private activeSpeed: number;
  private activeDirection: number;

  /**
   * Ultimo trio de bytes escrito em cada LED, empacotado, ou -1 quando nao
   * sabemos. O SMBus e lento e cada LED custa duas transacoes: nao reescrever
   * o que nao mudou e a diferenca entre um efeito fluido e um travado.
   */
  private lastWritten: number[];

  constructor(info: EneInfo) {
    this.device = info.device;
    this.variant = info.variant;
    this.version = info.signature;
    this.name = info.name;
    this.type = info.variant.type;

    // O original decide o fabricante pela string de identificacao: modulos de
    // memoria (DIMM_LED / AUDA) sao vendidos por varias marcas sobre o mesmo
    // controlador ENE, entao ele credita "ENE"; o resto e ASUS.
    this.vendor =
      info.signature.includes('DIMM_LED') || info.signature.includes('AUDA') ? 'ENE' : 'ASUS';

    this.id = `ene-smbus:${slug(info.device.busName)}:${hex2(info.device.address).toLowerCase()}`;
    this.location = `${info.device.busName}, address ${hex2(info.device.address)}`;

    const layout = buildZones(info.configTable, info.variant.channelCfg);
    this.builtZones = layout.zones;
    this.zones = layout.zones;
    this.ledNames = layout.ledNames;
    this.ledCount = layout.ledNames.length;
    this.lastWritten = new Array<number>(this.ledCount).fill(-1);

    this.modes = modesFor(supportsMode14(info.configTable, info.variant.channelCfg));

    const modeIdx = this.modes.findIndex((m) => m.value === info.activeModeValue);
    this.activeMode = modeIdx >= 0 ? modeIdx : this.directModeIndex;
    this.activeSpeed = info.activeSpeed;
    this.activeDirection = info.activeDirection === DIRECTION_REVERSE ? DIR_RIGHT : DIR_LEFT;
  }

  getActiveMode(): number {
    return this.activeMode;
  }

  /**
   * Programa o modo de firmware.
   *
   * Direct nao e um modo do registrador 0x8021: e o bit de "Direct Access" em
   * 0x8020. Os outros modos escrevem modo, velocidade e direcao e DESLIGAM o
   * Direct Access — nessa ordem, como o original, porque desligar antes faria
   * o firmware animar com o modo antigo por um instante.
   */
  setMode(modeIndex: number, options: SetModeOptions): void {
    const mode = this.modes[modeIndex] as EneModeSpec | undefined;
    if (!mode) {
      throw new Error(`modo ${modeIndex} nao existe no ENE SMBus`);
    }

    const speed =
      mode.speed === undefined
        ? 0
        : clampToRange(options.speed ?? mode.speed.default, mode.speed.min, mode.speed.max);

    const direction =
      mode.directions && mode.directions.length > 0
        ? options.direction === DIR_RIGHT
          ? DIR_RIGHT
          : DIR_LEFT
        : DIR_LEFT;

    this.activeMode = modeIndex;
    this.activeSpeed = speed;
    this.activeDirection = direction;

    if (mode.value === MODE_VALUE_DIRECT) {
      this.setDirect(true);
    } else {
      this.device.write(ENE_REG.MODE, toByte(mode.value));
      this.device.write(ENE_REG.SPEED, toByte(speed));
      this.device.write(
        ENE_REG.DIRECTION,
        direction === DIR_RIGHT ? DIRECTION_REVERSE : DIRECTION_FORWARD,
      );
      this.device.write(ENE_REG.APPLY, ENE_APPLY_VAL);
      this.setDirect(false);
    }

    // A troca de modo muda para qual registrador as cores vao (direto ou
    // efeito): o que estava em cache nao vale mais.
    this.lastWritten.fill(-1);

    if (options.colors && options.colors.length > 0) {
      this.updateLeds(expandColors(options.colors, this.ledCount));
    }
  }

  updateLeds(colors: readonly RGB[]): void {
    this.writeColors(0, colors);
  }

  updateZoneLeds(zoneIndex: number, colors: readonly RGB[]): void {
    const zone = this.builtZones[zoneIndex];
    if (!zone) {
      throw new Error(`zona ${zoneIndex} nao existe no ENE SMBus`);
    }
    this.writeColors(zone.offset, colors.slice(0, zone.ledCount));
  }

  /**
   * Grava o estado atual na flash do controlador.
   *
   * Reprograma o modo antes, como o original: o que vai para a flash e o que
   * esta nos registradores, entao salvar sem reafirmar gravaria o que por acaso
   * estiver la. Desgasta a flash — so a pedido explicito do usuario.
   */
  save(): void {
    const mode = this.modes[this.activeMode];
    if (mode) {
      this.setMode(this.activeMode, {
        speed: this.activeSpeed,
        direction: this.activeDirection,
      });
    }
    this.device.write(ENE_REG.APPLY, ENE_SAVE_VAL);
  }

  close(): void {
    // Nada a liberar: o barramento SMBus e do HAL, nao nosso.
  }

  /* ---------------------------------------------------------------- *
   * Interno                                                          *
   * ---------------------------------------------------------------- */

  private setDirect(enabled: boolean): void {
    this.device.write(ENE_REG.DIRECT, enabled ? 1 : 0);
    this.device.write(ENE_REG.APPLY, ENE_APPLY_VAL);
  }

  /**
   * Escreve cores a partir de um indice global de LED.
   *
   * Qual registrador recebe depende do modo: no Direct vai para o registrador
   * de cor direta e NAO se aplica nada (o firmware pinta na hora); em qualquer
   * outro modo vai para o registrador de cores de efeito e precisa do apply.
   *
   * Cada LED e um bloco de 3 bytes em `R, B, G` — a ordem do firmware — e o
   * bloco maximo da interface e exatamente 3. Pulamos LED que nao mudou: o
   * cache nao altera os bytes de quem muda, so evita transacao inutil num
   * barramento que custa milissegundos por transacao.
   */
  private writeColors(offset: number, colors: readonly RGB[]): void {
    const isDirect = this.modes[this.activeMode]?.value === MODE_VALUE_DIRECT;
    const baseReg = isDirect ? this.variant.directReg : this.variant.effectReg;

    const count = Math.min(colors.length, Math.max(0, this.ledCount - offset));
    let wrote = false;

    for (let i = 0; i < count; i++) {
      const led = offset + i;
      const color = colors[i]!;
      const r = toByte(color.r);
      const g = toByte(color.g);
      const b = toByte(color.b);

      const packed = (r << 16) | (g << 8) | b;
      if (this.lastWritten[led] === packed) continue;

      // Ordem R, B, G: e a do firmware, nao engano de transcricao.
      this.device.writeBlock(baseReg + 3 * led, Uint8Array.from([r, b, g]));
      this.lastWritten[led] = packed;
      wrote = true;
    }

    // Em modo de efeito as cores so entram em vigor depois do apply; no Direct
    // nao existe apply, e e justamente isso que o torna barato.
    if (wrote && !isDirect) {
      this.device.write(ENE_REG.APPLY, ENE_APPLY_VAL);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Deteccao                                                           *
 * ------------------------------------------------------------------ */

/**
 * Assinatura de leitura pura do ENE.
 *
 * Os registradores 0xA0 a 0xAF devolvem 0x00 a 0x0F — dezesseis leituras com
 * valor previsto, o que torna coincidencia implausivel. **Nada e escrito
 * aqui**, e e de proposito: esta funcao roda antes de qualquer escrita, em
 * endereco que ainda nao sabemos de quem e.
 *
 * O original faz o mesmo teste dentro de `TestForENESMBusController`, so que
 * seguido pela checagem de "Micron", que ja precisa escrever o seletor. Aqui as
 * duas fases estao separadas para que a ordem "le, confirma, so entao escreve"
 * seja visivel no codigo.
 */
export function hasEneReadSignature(device: EneDevice, bus: SmbusBus): boolean {
  if (!device.present()) return false;

  for (let reg = 0xa0; reg < 0xb0; reg++) {
    let value: number;
    try {
      value = bus.readByteData(device.address, reg);
    } catch {
      return false;
    }
    if (value !== reg - 0xa0) return false;
  }

  return true;
}

/**
 * "Micron" em 0x1030 significa que estamos falando com um SPD de memoria
 * Micron que respondeu por acidente, nao com um controlador ENE.
 */
function isMicronDevice(device: EneDevice): boolean {
  try {
    return cString(device.readBytes(ENE_REG.MICRON_CHECK, 16)) === 'Micron';
  } catch {
    // Ilegivel nao e prova de nada; a string de identificacao decide.
    return false;
  }
}

/**
 * Le a string de identificacao de 0x1000.
 *
 * Sao 16 bytes, mas o original guarda num buffer de 16 e forca `[15] = '\0'`:
 * so os 15 primeiros contam. Todas as assinaturas conhecidas tem 15 caracteres
 * ou menos, entao nao e truncamento — e o que o original compara.
 */
function readSignature(device: EneDevice): string {
  return cString(device.readBytes(ENE_REG.DEVICE_NAME, 16).subarray(0, 15));
}

/**
 * Tenta construir um controlador num endereco.
 *
 * Devolve `null` em qualquer dos motivos pelos quais o original desistiria:
 * ninguem no endereco, assinatura de registradores errada, device Micron,
 * string de identificacao desconhecida (o original zera a contagem de LEDs e
 * nao registra) ou configuracao sem nenhum LED.
 */
function tryBuild(
  bus: SmbusBus,
  address: number,
  expectedType: 'motherboard' | 'dram',
  log: (msg: string) => void,
): Controller | null {
  const device = new EneDevice(bus, address);
  const tag = `[ene] ${bus.name} ${hex2(address)}`;

  if (!hasEneReadSignature(device, bus)) return null;

  log(`${tag}: assinatura de registradores do ENE confere`);

  if (isMicronDevice(device)) {
    log(`${tag}: device Micron, ignorando`);
    return null;
  }

  const signature = readSignature(device);
  const variant = findVariant(signature);

  if (!variant) {
    log(`${tag}: identificacao "${signature}" nao e uma variante conhecida; ignorando`);
    return null;
  }

  if (variant.type !== expectedType) {
    log(
      `${tag}: identificacao "${signature}" e de ${variant.type}, ` +
        `mas o endereco e de ${expectedType}; ignorando`,
    );
    return null;
  }

  const configTable = device.readBytes(ENE_REG.CONFIG_TABLE, 64);
  const totalLeds = configTable[CONFIG.LED_COUNT] ?? 0;

  if (totalLeds === 0) {
    log(`${tag}: "${signature}" reportou zero LEDs; ignorando`);
    return null;
  }

  // Modo atual, para nao sobrescrever o que o usuario deixou no boot. O bit de
  // Direct Access tem precedencia: ligado, o modo em 0x8021 e irrelevante.
  const modeValue = device.read(ENE_REG.MODE);
  const speed = device.read(ENE_REG.SPEED);
  const direction = device.read(ENE_REG.DIRECTION);
  const directOn = device.read(ENE_REG.DIRECT) !== 0;

  const name =
    variant.type === 'dram'
      ? 'ENE DRAM'
      : // O original usa o nome da placa vindo do DMI ("ASUS " + modelo). O
        // `SmbusBus` do Lumen nao da acesso a DMI, entao ficamos no nome da
        // familia — a string de identificacao vai em `version`.
        'ASUS Aura Motherboard';

  log(
    `${tag}: ${variant.label} "${signature}", ${totalLeds} LEDs, ` +
      `modo ${directOn ? 'Direct' : modeValue}`,
  );

  return new EneSmbusController({
    device,
    variant,
    signature,
    configTable,
    name,
    activeModeValue: directOn ? MODE_VALUE_DIRECT : modeValue,
    activeSpeed: speed,
    activeDirection: direction,
  });
}

export const eneSmbusMotherboardDetector: ControllerDetector = {
  name: 'ENE (ASUS Aura) SMBus Motherboard',

  detect(ctx: DetectionContext): Controller[] {
    const found: Controller[] = [];

    for (const bus of ctx.smbus) {
      for (const address of AURA_MOBO_ADDRESSES) {
        try {
          const controller = tryBuild(bus, address, 'motherboard', ctx.log);
          if (controller) found.push(controller);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          ctx.log(`[ene] ${bus.name} ${hex2(address)}: falha na deteccao: ${message}`);
        }
        sleepSync(DETECT_DELAY_MS);
      }
    }

    return found;
  },
};

/**
 * Remapeia os modulos de memoria ENE para enderecos distintos.
 *
 * Todo modulo ENE acorda respondendo em 0x77. Com varios instalados, eles se
 * atropelam, e o jeito de separa-los — o mesmo que o software da ASUS usa — e
 * escrever em 0x77 o indice do slot (0x80F8) e o endereco de destino (0x80F9,
 * deslocado um bit a esquerda, que e a forma de 8 bits do endereco I2C). O
 * modulo sai de 0x77 e o proximo aparece la.
 *
 * O remapeamento vale so enquanto a maquina estiver ligada; nada e gravado.
 *
 * **Diferenca deliberada do original.** Ele escreve em 0x77 com base apenas em
 * "alguem respondeu ali". 0x77 nao e exclusivo do ENE — e tambem onde mora o
 * controlador de memoria da Corsair, entre outros — e mandar um seletor de
 * registrador ENE para o firmware errado e exatamente o que o contrato deste
 * projeto proibe. Entao exigimos a assinatura de leitura em 0x77 antes de
 * escrever qualquer coisa. Quem e ENE passa; quem nao e, fica em paz.
 */
function remapRamModules(bus: SmbusBus, log: (msg: string) => void): void {
  const base = new EneDevice(bus, ENE_RAM_BASE_ADDRESS);

  if (!hasEneReadSignature(base, bus)) {
    log(
      `[ene] ${bus.name}: ${hex2(ENE_RAM_BASE_ADDRESS)} nao tem assinatura de ENE; ` +
        'remapeamento de memoria cancelado',
    );
    return;
  }

  // O indice NAO reinicia a cada slot: ele avanca pela lista procurando o
  // proximo endereco livre, como no original.
  let addressIdx = -1;

  for (let slot = 0; slot < ENE_RAM_MAX_SLOTS; slot++) {
    if (!base.present()) {
      log(`[ene] ${bus.name}: nada mais em ${hex2(ENE_RAM_BASE_ADDRESS)}, remapeamento concluido`);
      return;
    }

    // Avanca enquanto o endereco candidato estiver ocupado.
    let occupied = true;
    while (occupied) {
      addressIdx++;
      if (addressIdx >= ENE_RAM_ADDRESSES.length) return;

      const candidate = ENE_RAM_ADDRESSES[addressIdx]!;
      occupied = new EneDevice(bus, candidate).present();
    }

    const target = ENE_RAM_ADDRESSES[addressIdx]!;
    // O destino vem de uma lista constante, mas quem calcula endereco verifica.
    assertNotSpd(target);

    log(`[ene] ${bus.name}: remapeando slot ${slot} para ${hex2(target)}`);
    base.write(ENE_REG.SLOT_INDEX, slot);
    base.write(ENE_REG.I2C_ADDRESS, (target << 1) & 0xff);
  }
}

export const eneSmbusDramDetector: ControllerDetector = {
  name: 'ENE SMBus DRAM',

  detect(ctx: DetectionContext): Controller[] {
    const found: Controller[] = [];

    for (const bus of ctx.smbus) {
      try {
        remapRamModules(bus, ctx.log);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.log(`[ene] ${bus.name}: remapeamento de memoria falhou: ${message}`);
      }

      for (const address of ENE_RAM_ADDRESSES) {
        try {
          const controller = tryBuild(bus, address, 'dram', ctx.log);
          if (controller) found.push(controller);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          ctx.log(`[ene] ${bus.name} ${hex2(address)}: falha na deteccao: ${message}`);
        }
        sleepSync(DETECT_DELAY_MS);
      }
    }

    return found;
  },
};
