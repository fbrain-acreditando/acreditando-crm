// Story 2.80, AC6b — sem a senha certa, nada acontece.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { criar, rodar, reabrir } = vi.hoisted(() => ({ criar: vi.fn(() => ({})), rodar: vi.fn(), reabrir: vi.fn() }));
vi.mock('@/lib/supabase/staticAdminClient', () => ({ createStaticAdminClient: criar }));
vi.mock('@/lib/messaging/autoria/rodada', () => ({ rodar, reabrir }));
import { POST } from './route';

const chamar = (auth: string | null, corpo: unknown = { tipo: 'rotina' }) =>
  POST(new Request('http://x/api/cron/autor-da-mensagem', {
    method: 'POST', body: JSON.stringify(corpo), headers: auth === null ? {} : { authorization: auth },
  }));

beforeEach(() => {
  vi.stubEnv('CRON_SECRET', 'certa');
  criar.mockClear();
  rodar.mockReset().mockResolvedValue({ ok: true });
  reabrir.mockReset().mockResolvedValue(3);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('senha', () => {
  it.each([[null], ['Bearer errada'], ['certa'], ['Bearer '], ['Bearer certaX'], ['Bearer undefined']])(
    '%s: 401, sem banco e sem API', async (a) => {
      const f = vi.spyOn(globalThis, 'fetch');
      expect((await chamar(a)).status).toBe(401);
      expect(criar).not.toHaveBeenCalled();
      expect(rodar).not.toHaveBeenCalled();
      expect(f).not.toHaveBeenCalled();
    });
  it('sem segredo no servidor ninguém entra', async () => {
    vi.stubEnv('CRON_SECRET', '');
    for (const a of ['Bearer ', 'Bearer undefined', 'Bearer certa']) expect((await chamar(a)).status).toBe(401);
  });
  it('certa: roda', async () => {
    expect((await chamar('Bearer certa')).status).toBe(200);
    expect(rodar).toHaveBeenCalledWith({}, 'rotina');
  });
  it('reabrir sem a senha: 401 e nada muda', async () => {
    for (const a of [null, 'Bearer errada']) expect((await chamar(a, { tipo: 'reabrir', conversa: 'todas' })).status).toBe(401);
    expect(reabrir).not.toHaveBeenCalled();
    expect(criar).not.toHaveBeenCalled();
  });
  it('reabrir todas ou uma', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(await (await chamar('Bearer certa', { tipo: 'reabrir', conversa: 'todas' })).json()).toEqual({ reabertas: 3 });
    await chamar('Bearer certa', { tipo: 'reabrir', conversa: id });
    expect(reabrir.mock.calls.map((c) => c[1])).toEqual([null, id]);
    expect(rodar).not.toHaveBeenCalled();
  });
  it('reabrir sem dizer o quê: 400', async () => {
    for (const conversa of [undefined, null, '', 'x', 5, {}]) {
      expect((await chamar('Bearer certa', { tipo: 'reabrir', conversa })).status).toBe(400);
    }
    expect(reabrir).not.toHaveBeenCalled();
  });
  it('tipo inválido: 400', async () => {
    expect((await chamar('Bearer certa', { tipo: 'x' })).status).toBe(400);
    expect(rodar).not.toHaveBeenCalled();
  });
  it('erro não vaza nada', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    rodar.mockRejectedValue(new Error('certa TOKEN'));
    const r = await chamar('Bearer certa');
    expect(r.status).toBe(500);
    expect(JSON.stringify(log.mock.calls) + (await r.text())).not.toMatch(/certa|TOKEN/);
  });
});
