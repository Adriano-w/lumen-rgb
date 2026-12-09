# Portando um driver do OpenRGB para o Lumen

Este documento é o contrato. Um driver que o siga entra no app sem ajuste;
um que não siga vira retrabalho.

Fonte: OpenRGB `release_1.1`, GPL-2.0-or-later. O Lumen é GPL-2.0-or-later
justamente para poder portar. **Todo arquivo portado começa com um cabeçalho
creditando os arquivos de origem e o autor original.** Isso não é formalidade:
é a condição da licença.

```ts
/*
 * Lumen — GPL-2.0-or-later. Veja LICENSE.
 *
 * Driver portado do OpenRGB (GPL-2.0-or-later), release_1.1:
 *   Controllers/<X>/<Y>.cpp
 * Autor original: <nome>.
 */
```

---

## A regra que não se negocia

**Nunca escreva em `0x50`–`0x57` no SMBus.** É o SPD da memória. Escrever ali
reprograma os timings que a BIOS lê no POST, e a máquina para de bootar — sem
tela, sem recuperação pela BIOS, porque a BIOS depende do que foi perdido.

O transporte bloqueia isso (`assertWritableAddress` em `hal/smbus.ts`) e há
teste (`npm run probe:spd-guard`). A guarda é a última linha, não a primeira:
não escreva código que dependa dela para estar correto.

Ler o SPD é permitido e é assim que se detecta um módulo no slot.

Na detecção por SMBus, **identifique por assinatura antes de assumir o
device**. Encostar numa escrita no endereço errado é dano real no hardware de
outra pessoa.

---

## O que você escreve

Dois objetos, no mesmo arquivo, em `src/main/engine/controllers/<familia>.ts`:

1. Uma classe que implementa `Controller` (veja `hal/types.ts`).
2. Um objeto que implementa `ControllerDetector`, exportado.

Depois, uma linha em `engine/detector.ts` na lista `modules`. O detector acha
qualquer export com o formato certo, então o nome da export é livre.

Leia `controllers/kingston-fury.ts` (SMBus) e `controllers/logitech-hidpp.ts`
(HID) antes de começar. Eles são a referência de estilo e já resolveram
problemas que você vai encontrar.

### O que o `Controller` promete

- **`id` estável entre reinícios.** Derive de barramento + endereço, ou de
  VID/PID + caminho. **Nunca de índice de enumeração** — a ordem muda e o
  usuário perde a configuração dele.
- **Sem IO no construtor.** O detector constrói candidatos e descarta os que
  não responderem.
- **`transport` declarado explicitamente**, nunca inferido do texto de
  `location`. Isso já causou bug: um driver reescreveu a própria mensagem e a
  placa-mãe passou a ser atualizada a 20 fps em vez de 8.
- **`writeWearRisk: true`** se o firmware autossalva na flash a cada escrita
  de cor. O motor de efeitos reduz a taxa para não consumir a flash do
  usuário. Na dúvida sobre um controlador de placa-mãe, marque `true`.

---

## Como verificar sem ter o hardware

Você quase certamente não tem o device. Isso não te dispensa de provar que o
port está certo — muda só o que você prova.

**Escreva um teste de bytes.** Pegue do `.cpp` original a sequência exata que
ele põe no fio para uma operação concreta e afirme que a sua produz a mesma.
É o que pega os erros que realmente acontecem num port: endianness trocada,
offset deslocado em um, um campo de tamanho que conta o header e outro que
não, bytes de padding esquecidos.

```ts
// Do original: razer_report tem 90 bytes, status 0x00, id 0x1F,
// e o CRC é XOR dos bytes 2..87.
const packet = buildReport({ /* ... */ });
assertBytes(packet, [0x00, 0x1f, 0x00, 0x00, 0x00, 0x02, 0x0f, 0x02, /* ... */]);
```

Ponha em `scripts/probe-<familia>.ts`, registre em `package.json` como
`probe:<familia>`, e **rode**. Um probe que não roda não é evidência.

Não invente os bytes esperados a partir do seu próprio código — isso só prova
que ele concorda consigo mesmo. Derive do `.cpp`.

### Diga o que você não verificou

No fim, relate em uma linha por item: o que tem teste de bytes, o que foi
transcrição direta sem teste, e o que você teve que interpretar porque o
original estava ambíguo. **Não relate como testado o que não foi.** Essa lista
vira nota de release para o usuário, que vai decidir o que arriscar no PC
dele.

---

## Decisões já tomadas (não reabra)

- **Palavras de 64 bits do PawnIO voltam como `bigint`**, não `number`.
  `number` perde precisão acima de 2^53 e o payload chega corrompido ao
  driver, como `E_INVALIDARG`.
- **`writeWordData` manda UM `u16`**, não dois bytes em entradas separadas —
  a union `i2c_smbus_data` guarda a palavra inteira num campo só.
- **Bloco SMBus de comprimento zero não existe**; o módulo recusa. Traduza
  para `writeByteData(cmd, 0)` — é byte a byte a mesma transação no fio.
- **Nada de `koffi.view()`.** O sandbox do V8 proíbe `ArrayBuffer` sobre
  memória externa: passa em Node puro e mata o Electron em produção. Use
  `Buffer.alloc` + `koffi.encode`.
- **Pausas curtas usam `sleepSync` de `hal/timing.ts`**, não `Atomics.wait`.
  A granularidade do timer do Windows é ~15,6 ms e transformou 24 ms em
  751 ms de latência de frame.
- **O SMBus é serializado por um mutex global** (`Global\Access_SMBUS.HTP.Method`).
  Já está no transporte; não reimplemente.

---

## Estilo

Escreva como o código vizinho. Especificamente:

- Comentário explica **por quê**, não o quê. `0x32 é a contagem de LEDs do
  header ARGB — escrever um bloco vazio ali zera a contagem` vale; `escreve
  0x32` não.
- Quando um valor mágico vem de engenharia reversa e você não sabe o que
  significa, **diga isso** em vez de inventar uma explicação.
- Português sem acento nos comentários de código, como o resto do projeto.
- Sem `any`. `npm run typecheck` tem que passar.
