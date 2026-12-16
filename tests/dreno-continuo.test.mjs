import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ler = (...partes) => fs.readFileSync(path.join(root, ...partes), 'utf8');

test('PDV drena a fila em rodadas continuas (nao 30 itens a cada 5 min)', () => {
  const html = ler('vendas.html');
  assert.match(html, /const DRENO_LOTE = 200;/);
  assert.match(html, /const DRENO_MAX_RODADAS = 12;/);
  assert.match(html, /const DRENO_REAGENDA_MS = 15000;/);
  // Enquanto houver fila, continua; e se sobrar, volta em 15 s.
  assert.match(html, /for\(let rodada = 0; rodada < DRENO_MAX_RODADAS; rodada\+\+\)/);
  assert.match(html, /if\(!caiu\) agendarDrenoSeguinte\(elegiveis\);/);
  assert.match(html, /function agendarDrenoSeguinte\(/);
  // Item envenenado no topo nao pode bloquear os saudaveis atras dele.
  assert.match(html, /itens\.filter\(i => \(i\.tentativas \|\| 0\) < 5\)\.slice\(0, DRENO_LOTE\)/);
  assert.doesNotMatch(html, /itens\.slice\(0, 30\)/);
});

test('cancelamento fura a fila e nao se perde no meio de um dreno', () => {
  const html = ler('vendas.html');
  assert.match(html, /function enfileirarPedidoPrioritario\(p\)/);
  assert.match(html, /prioridade: true/);
  assert.match(html, /const prioridade = !!\(p\.cancelamentoSolicitado \|\| p\.status === 'cancelado'/);
  // Pedido ja na fila e atualizado (e reposicionado) quando vira cancelamento.
  assert.match(html, /if\(naFila\.has\(k\) && !prioridade\) continue;/);
  assert.match(html, /enfileirarPedidoPrioritario\(p\);/);
  // Solicitacao/desfazer/recusa/aprovacao usam o caminho prioritario.
  assert.match(html, /function solicitarCancelamentoPortal[\s\S]{0,900}enfileirarPedidoPrioritario\(p\)/);
  assert.match(html, /function desfazerCancelamentoPortal[\s\S]{0,900}enfileirarPedidoPrioritario\(p\)/);
  // Uma sincronizacao pedida durante outra nao e descartada: roda de novo depois.
  assert.match(html, /if\(_sincronizando \|\| _drenando\)\{\s*_syncPendente = true;/);
  assert.match(html, /if\(_syncPendente\)\{\s*_syncPendente = false;\s*agendarSincronizacao\(600\);/);
});

test('sidecar coloca item prioritario na frente da outbox', () => {
  const sidecar = ler('sidecar', 'natal-core.cjs');
  assert.match(sidecar, /function enfileirarPortal\(\{ tipo, chave, payload, prioridade = false \} = \{\}\)/);
  assert.match(sidecar, /if \(prioridade\) filaPortal\.unshift\(item\);/);
  assert.match(sidecar, /const paraFrente = \(item\) => \{/);
  assert.match(sidecar, /paraFrente\(existente\);/);
  assert.match(sidecar, /prioridade: !!body\.prioridade/);
});

async function subirSidecar(pasta) {
  const porta = 23000 + Math.floor(Math.random() * 1000);
  let logs = '';
  const child = spawn(process.execPath, ['sidecar/natal-core.cjs'], {
    cwd: root,
    env: {
      ...process.env,
      NATAL_PORT: String(porta),
      NATAL_HOST: '127.0.0.1',
      NATAL_PHOTOS_FOLDER: pasta,
      NATAL_DATA_DIR: path.join(pasta, 'natal-app'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const base = `http://127.0.0.1:${porta}`;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(base + '/api/health', { signal: AbortSignal.timeout(500) });
      if (res.ok) return { child, base };
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill();
  throw new Error('sidecar nao subiu\n' + logs);
}

async function parar(child) {
  if (!child || child.exitCode !== null) return;
  try { child.stdin.end(); } catch {}
  child.kill();
  await Promise.race([once(child, 'exit'), new Promise((r) => setTimeout(r, 1500))]);
  if (child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch {}
    await Promise.race([once(child, 'exit'), new Promise((r) => setTimeout(r, 1000))]);
  }
}

test('fila real: prioridade vai para a frente, atualiza o payload e nao duplica', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'natal-dreno-'));
  const { child, base } = await subirSidecar(tmp);
  const post = async (body) => {
    const res = await fetch(base + '/api/portal/fila', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const fila = async () => (await (await fetch(base + '/api/portal/fila')).json()).itens;
  const chaves = async () => (await fila()).map((i) => i.chave);

  try {
    for (const chave of ['PED-A', 'PED-B', 'PED-C']) {
      const r = await post({ tipo: 'pedido', chave, payload: { id: chave, status: 'pago' } });
      assert.equal(r.status, 200);
      assert.equal(r.json.criado, true);
    }
    assert.deepEqual(await chaves(), ['PED-A', 'PED-B', 'PED-C']);

    // Cancelamento de A (que ja esta no fundo da fila) fura para a frente.
    let r = await post({
      tipo: 'pedido',
      chave: 'PED-D',
      payload: { id: 'PED-D', status: 'pago', cancelamentoSolicitado: true },
      prioridade: true,
    });
    assert.equal(r.json.criado, true);
    assert.deepEqual(await chaves(), ['PED-D', 'PED-A', 'PED-B', 'PED-C']);

    // Atualizar um item ja enfileirado com prioridade: reposiciona e troca o payload.
    r = await post({
      tipo: 'pedido',
      chave: 'PED-A',
      payload: { id: 'PED-A', status: 'pago', cancelamentoSolicitado: true },
      prioridade: true,
    });
    assert.equal(r.json.criado, false);
    assert.deepEqual(await chaves(), ['PED-A', 'PED-D', 'PED-B', 'PED-C']);
    const itens = await fila();
    assert.equal(itens.length, 4, 'prioridade nao pode duplicar o registro');
    const a = itens.find((i) => i.chave === 'PED-A');
    assert.equal(a.payload.cancelamentoSolicitado, true);
    assert.equal(a.tentativas, 0);
  } finally {
    await parar(child);
  }
});
