/**
 * worker.js — Cloudflare Worker Anycast para QR Code & Código de Barras Pro API
 *
 * @license MIT
 * @see https://github.com/clepta2/qrcode-pro
 */

import { gerarQr, gerarQrSvg, gerarQrTexto } from './qr-engine.js';
import { gerarBarras, gerarBarrasSvg, validarGtin, linhaDigitavelParaCodigoBarras, FORMATOS_BARRAS } from './barcode-engine.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Expose-Headers': 'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After',
  'Access-Control-Max-Age': '86400',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin'
};

const LIMITE_PUBLICO = { rpm: 30, cotaDiaria: 500 };

const MAX_CONTEUDO = 4000;
const minuteBuckets = new Map();
const dailyBuckets = new Map();

function bucketPorIp(request) {
  const ip = request.headers.get('cf-connecting-ip') || 'sem-ip';
  let h = 2166136261;
  for (let i = 0; i < ip.length; i++) { h ^= ip.charCodeAt(i); h = Math.imul(h, 16777619); }
  return 'ip_' + (h >>> 0).toString(36);
}

function aplicarRateLimit(keyId, config) {
  const now = Date.now();
  let d = dailyBuckets.get(keyId);
  if (!d || now > d.resetAt) { d = { count: 0, resetAt: now + 86400000 }; dailyBuckets.set(keyId, d); }
  let m = minuteBuckets.get(keyId);
  if (!m || now > m.resetAt) { m = { count: 0, resetAt: now + 60000 }; minuteBuckets.set(keyId, m); }
  if (d.count >= config.cotaDiaria) {
    return { ok: false, error: 'DAILY_LIMIT_EXCEEDED', message: 'Cota diária pública excedida.', resetEmSegundos: Math.ceil((d.resetAt - now) / 1000) };
  }
  if (m.count >= config.rpm) {
    return { ok: false, error: 'RATE_LIMIT_EXCEEDED', message: `Limite público de ${config.rpm} RPM excedido.`, resetEmSegundos: Math.ceil((m.resetAt - now) / 1000) };
  }
  d.count++; m.count++;
  return { ok: true, rpmRestante: Math.max(0, config.rpm - m.count), resetAt: m.resetAt };
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS, ...extra }
  });
}

function svgResponse(svg, extra = {}) {
  return new Response(svg, {
    headers: { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS, ...extra }
  });
}

async function lerParametros(request, url) {
  const p = Object.fromEntries(url.searchParams.entries());
  if (request.method === 'POST') {
    const texto = await request.text();
    if (texto.length > 16384) { const e = new Error('CORPO_MUITO_GRANDE'); e.status = 413; throw e; }
    if (texto) { try { Object.assign(p, JSON.parse(texto)); } catch (_) {} }
  }
  return p;
}

function conteudoDe(p) {
  const c = p.conteudo ?? p.texto ?? p.dados ?? p.url ?? p.data ?? p.valor;
  if (c === undefined || c === null || String(c) === '') throw new RangeError('Informe o conteúdo em "conteudo" (ou "texto", "url").');
  const s = String(c);
  if (s.length > MAX_CONTEUDO) throw new RangeError(`Conteúdo excede ${MAX_CONTEUDO} caracteres.`);
  return s;
}

const opcoesQr = p => ({
  ecc: p.ecc || p.correcao || 'M',
  tamanho: p.tamanho,
  margem: p.margem,
  cor: p.cor,
  fundo: p.fundo,
  estilo: p.estilo,
  tema: p.tema || 'light',
  borda: p.borda === 'false' ? false : p.borda,
  raio: p.raio === undefined ? undefined : Math.min(50, Math.max(0, Number(p.raio) || 0)),
  logo: p.logo,
  mascara: p.mascara !== undefined && p.mascara !== '' ? Number(p.mascara) : undefined,
  aumentarEcc: p.aumentarEcc === undefined ? true : p.aumentarEcc !== 'false' && p.aumentarEcc !== false
});

// Helpers de payload (formatos de conteúdo mais usados)
function escaparWifi(s) { return String(s).replace(/([\\;,:"])/g, '\\$1'); }
function escaparVcard(s) { return String(s).replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n'); }

function montarPayloadBruto(tipo, p) {
  switch (String(tipo).toLowerCase()) {
    case 'texto':
    case 'url':
      return conteudoDe(p);
    case 'wifi': {
      if (!p.ssid) throw new RangeError('Informe "ssid".');
      const seg = String(p.seguranca || (p.senha ? 'WPA' : 'nopass')).toUpperCase();
      if (!['WPA', 'WEP', 'NOPASS'].includes(seg)) throw new RangeError('seguranca deve ser WPA, WEP ou nopass.');
      return `WIFI:T:${seg === 'NOPASS' ? 'nopass' : seg};S:${escaparWifi(p.ssid)};${seg !== 'NOPASS' ? `P:${escaparWifi(p.senha || '')};` : ''}${p.oculta === 'true' || p.oculta === true ? 'H:true;' : ''};`;
    }
    case 'whatsapp': {
      const tel = String(p.telefone || '').replace(/\D/g, '');
      if (tel.length < 10) throw new RangeError('Informe "telefone" com DDD (ex.: 11999998888).');
      const completo = tel.length <= 11 ? '55' + tel : tel;
      return `https://wa.me/${completo}${p.mensagem ? '?text=' + encodeURIComponent(p.mensagem) : ''}`;
    }
    case 'email': {
      if (!p.para) throw new RangeError('Informe "para".');
      const q = [p.assunto ? 'subject=' + encodeURIComponent(p.assunto) : '', p.corpo ? 'body=' + encodeURIComponent(p.corpo) : ''].filter(Boolean).join('&');
      return `mailto:${p.para}${q ? '?' + q : ''}`;
    }
    case 'telefone':
      if (!p.telefone) throw new RangeError('Informe "telefone".');
      return `tel:${String(p.telefone).replace(/[^\d+]/g, '')}`;
    case 'sms':
      if (!p.telefone) throw new RangeError('Informe "telefone".');
      return `SMSTO:${String(p.telefone).replace(/[^\d+]/g, '')}:${p.mensagem || ''}`;
    case 'geo': {
      const lat = Number(p.lat), lng = Number(p.lng ?? p.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new RangeError('Informe "lat" e "lng" válidos.');
      return `geo:${lat},${lng}`;
    }
    case 'vcard': {
      if (!p.nome) throw new RangeError('Informe "nome".');
      const linhas = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${escaparVcard(p.nome)}`];
      if (p.empresa) linhas.push(`ORG:${escaparVcard(p.empresa)}`);
      if (p.cargo) linhas.push(`TITLE:${escaparVcard(p.cargo)}`);
      if (p.telefone) linhas.push(`TEL;TYPE=CELL:${escaparVcard(p.telefone)}`);
      if (p.email) linhas.push(`EMAIL:${escaparVcard(p.email)}`);
      if (p.site) linhas.push(`URL:${escaparVcard(p.site)}`);
      linhas.push('END:VCARD');
      return linhas.join('\n');
    }
    default:
      throw new RangeError('Tipo inválido. Use: texto, url, wifi, whatsapp, email, telefone, sms, geo, vcard.');
  }
}

export function montarPayload(tipo, p) {
  const payload = montarPayloadBruto(tipo, p);
  if (payload.length > MAX_CONTEUDO) throw new RangeError(`Conteúdo excede ${MAX_CONTEUDO} caracteres.`);
  return payload;
}

function valorBarcode(valor) {
  const v = String(valor);
  if (v.length > 200) throw new RangeError('Código de barras excede 200 caracteres.');
  return v;
}

export const TIPOS_PAYLOAD = ['texto', 'url', 'wifi', 'whatsapp', 'email', 'telefone', 'sms', 'geo', 'vcard'];

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '') || '/';

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (request.method !== 'GET' && request.method !== 'POST') return json({ ok: false, erro: 'METODO_NAO_PERMITIDO' }, 405, { Allow: 'GET, POST, OPTIONS', 'Cache-Control': 'no-store' });
    if (url.search.length > 4096) return json({ ok: false, erro: 'QUERY_MUITO_GRANDE' }, 414, { 'Cache-Control': 'no-store' });
    const rate = aplicarRateLimit(bucketPorIp(request), LIMITE_PUBLICO);
    const rh = { 'Cache-Control': 'no-store', 'X-RateLimit-Limit': String(LIMITE_PUBLICO.rpm), 'X-RateLimit-Remaining': String(rate.ok ? rate.rpmRestante : 0), 'X-RateLimit-Reset': String(Math.ceil((rate.resetAt || (Date.now() + (rate.resetEmSegundos || 60) * 1000)) / 1000)) };
    if (!rate.ok) return json(rate, 429, { ...rh, 'Retry-After': String(rate.resetEmSegundos || 60) });

    try {
      const p = await lerParametros(request, url);

      if (path === '/' || path === '/health' || path === '/status' || path === '/api/qrcode/health') {
        return json({ ok: true, servico: 'QR Code & Código de Barras Pro API', versao: '1.0.0' }, 200, rh);
      }

      if (path === '/api/qrcode.svg' || path === '/api/qrcode' || path === '/api/qr.svg') {
        const { svg } = gerarQrSvg(conteudoDe(p), opcoesQr(p));
        return svgResponse(svg, rh);
      }

      if (path === '/api/qrcode/json') {
        const qr = gerarQr(conteudoDe(p), opcoesQr(p));
        return json({ ok: true, versao: qr.versao, tamanho: qr.tamanho, ecc: qr.ecc, mascara: qr.mascara, modo: qr.modo, modulos: qr.modulos.map(l => l.map(c => (c ? 1 : 0)).join('')) }, 200, rh);
      }

      if (path === '/api/qrcode/texto') {
        return new Response(gerarQrTexto(conteudoDe(p), opcoesQr(p)), {
          headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS, ...rh }
        });
      }

      const mTipo = path.match(/^\/api\/qrcode\/([a-z]+)\.svg$/i);
      if (mTipo) {
        const { svg } = gerarQrSvg(montarPayload(mTipo[1], p), opcoesQr(p));
        return svgResponse(svg, rh);
      }

      if (path === '/api/barcode/gtin/validar' || path.startsWith('/api/barcode/gtin/validar/')) {
        const codigo = decodeURIComponent(path.split('/').pop() === 'validar' ? (p.codigo || '') : path.split('/').pop());
        if (!codigo) return json({ ok: false, erro: 'PARAMETROS_OBRIGATORIOS', mensagem: 'Informe o código GTIN.' }, 400, rh);
        return json({ ok: true, ...validarGtin(codigo) }, 200, rh);
      }

      if (path === '/api/barcode/boleto/converter') {
        const cod = linhaDigitavelParaCodigoBarras(p.linha || p.codigo || '');
        return json({ ok: true, codigoBarras: cod, tamanho: cod.length }, 200, rh);
      }

      const mBarSvg = path.match(/^\/api\/barcode\/([a-z0-9]+)\.svg$/i);
      if (mBarSvg) {
        const valor = p.valor ?? p.conteudo ?? p.codigo;
        if (valor === undefined || valor === '') throw new RangeError('Informe o código em "valor".');
        const { svg } = gerarBarrasSvg(mBarSvg[1], valorBarcode(valor), { modulo: p.modulo, altura: p.altura, texto: p.texto, cor: p.cor, corTexto: p.corTexto, fundo: p.fundo, tema: p.tema || 'light', borda: p.borda === 'false' ? false : p.borda, raio: p.raio === undefined ? undefined : Math.min(50, Math.max(0, Number(p.raio) || 0)) });
        return svgResponse(svg, rh);
      }

      const mBarJson = path.match(/^\/api\/barcode\/([a-z0-9]+)\/json$/i);
      if (mBarJson) {
        const valor = p.valor ?? p.conteudo ?? p.codigo;
        if (valor === undefined || valor === '') throw new RangeError('Informe o código em "valor".');
        const b = gerarBarras(mBarJson[1], valorBarcode(valor));
        return json({ ok: true, formato: b.formato, nome: b.nome, codigo: b.texto, modulos: b.bits.length, bits: b.bits }, 200, rh);
      }

      return json({ ok: false, erro: 'ROTA_NAO_ENCONTRADA', mensagem: `Rota "${path}" não existe. Consulte GET /health.` }, 404, rh);
    } catch (e) {
      if (e && e.status === 413) return json({ ok: false, erro: 'CORPO_MUITO_GRANDE' }, 413, rh);
      if (e instanceof RangeError) return json({ ok: false, erro: 'PARAMETRO_INVALIDO', mensagem: e.message }, 400, rh);
      return json({ ok: false, erro: 'ERRO_INTERNO', mensagem: 'Falha inesperada ao processar a requisição.' }, 500, rh);
    }
  }
};
