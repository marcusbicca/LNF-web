import { useState, useSyncExternalStore, type ReactNode } from 'react'
import { useApp } from '../context/AppContext'
import type { Config } from '../types'
import { SupabaseService, type ResultadoChaveDev } from '../services/supabase'
import { GitHubService } from '../services/github'
import { chamarFluxoUsuarios, TENANT_PADRAO } from '../services/usuariosPa'
import {
  importarLnfFiles,
  IMPORT_DEFAULTS,
  type ImportStepResult,
} from '../services/importLnfFiles'
import {
  lerChamadasPa,
  limparChamadasPa,
  observarPa,
  relatorioPa,
  resumir,
  type PaCall,
} from '../services/paLog'

export function Configuracoes() {
  const { config, salvarConfig, carregarItens, carregandoItens, erroItens, itens } = useApp()

  const [form, setForm] = useState<Config>({
    paUrl: config?.paUrl ?? '',
    edgeUrl: config?.edgeUrl ?? '',
    edgeChave: config?.edgeChave ?? '',
    itensPath: config?.itensPath ?? 'itens.json',
    usuario: config?.usuario ?? '',
    usuariosPaUrl: config?.usuariosPaUrl ?? '',
    chaveDev: config?.chaveDev ?? '',
  })

  // O veredito vale para os valores conferidos: editar qualquer campo o apaga.
  const [chave, setChave] = useState<ResultadoChaveDev | null>(null)
  const [conferindo, setConferindo] = useState(false)
  const [salvo, setSalvo] = useState(false)

  function set(field: keyof Config, value: string) {
    setForm(f => ({ ...f, [field]: value }))
    setChave(null)
    setSalvo(false)
  }

  async function conferirChave(): Promise<ResultadoChaveDev> {
    setConferindo(true)
    const r = await new SupabaseService(form).conferirChaveDev()
    setChave(r)
    setConferindo(false)
    return r
  }

  // Confere ANTES de guardar: uma chave errada guardada iria em toda chamada e
  // bloquearia o dev em poucas aberturas. Errada, salva o resto sem ela.
  // Bloqueada também: a resposta é a mesma na 5ª errada e na certa.
  async function salvar() {
    setSalvo(false)
    const r = await conferirChave()
    salvarConfig(r.estado === 'errada' || r.estado === 'bloqueada' ? { ...form, chaveDev: '' } : form)
    setSalvo(true)
  }

  return (
    <div className="p-4 space-y-5 max-w-lg mx-auto">
      <h2 className="text-xl font-bold">Configurações</h2>

      <div className="space-y-4">
        <Field label="URL da Edge Function (lnf-api)">
          <input
            value={form.edgeUrl}
            onChange={e => set('edgeUrl', e.target.value)}
            placeholder="https://<ref>.supabase.co/functions/v1/lnf-api"
            className="input"
          />
        </Field>

        <Field label="Código da Edge Function (LNF_CHAVE)">
          <input
            type="password"
            value={form.edgeChave}
            onChange={e => set('edgeChave', e.target.value)}
            placeholder="o valor definido em LNF_CHAVE"
            className="input"
          />
        </Field>

        <Field label="URL do Power Automate (usada só com a Edge acima vazia)">
          <input
            type="password"
            value={form.paUrl}
            onChange={e => set('paUrl', e.target.value)}
            placeholder="https://...powerautomate.../invoke?..."
            className="input"
          />
        </Field>

        <p className="text-xs text-gray-500 -mt-2">
          {form.edgeUrl
            ? 'Transporte em uso: Edge Function. Esvazie a URL dela para voltar ao Power Automate.'
            : 'Transporte em uso: Power Automate. Preencha a URL da Edge Function para trocar.'}
        </p>

        <Field label="Chave de dev (só para o nível 3)">
          <input
            type="password"
            value={form.chaveDev ?? ''}
            onChange={e => set('chaveDev', e.target.value)}
            placeholder="o valor definido em LNF_CHAVE_DEV"
            className="input"
          />
        </Field>
        <StatusChaveDev
          resultado={chave}
          conferindo={conferindo}
          salvo={salvo}
          temChave={!!form.chaveDev?.trim()}
          usuario={form.usuario}
          onConferir={() => void conferirChave()}
        />

        <Field label="URL do fluxo de busca de usuários (Power Automate)">
          <input
            type="password"
            value={form.usuariosPaUrl ?? ''}
            onChange={e => set('usuariosPaUrl', e.target.value)}
            placeholder="https://...powerautomate.../invoke?..."
            className="input"
          />
        </Field>

        <Field label="Usuário (autoriza quem pode gravar)">
          <input
            value={form.usuario}
            onChange={e => set('usuario', e.target.value)}
            placeholder="seu.login"
            className="input"
          />
        </Field>
      </div>

      <div className="flex gap-3">
        <button
          onClick={() => void salvar()}
          disabled={conferindo}
          className="flex-1 bg-green-600 hover:bg-green-500 disabled:opacity-40 text-white font-medium py-2.5 rounded-lg transition-colors"
        >
          {conferindo ? 'Conferindo...' : salvo ? 'Salvo ✓' : 'Salvar'}
        </button>
        <button
          onClick={() => void carregarItens()}
          disabled={carregandoItens || !config}
          className="flex-1 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-white font-medium py-2.5 rounded-lg transition-colors"
        >
          {carregandoItens ? 'Carregando...' : 'Testar Conexão'}
        </button>
      </div>

      {erroItens && (
        <div className="bg-red-950 border border-red-800 rounded-lg p-3 text-red-300 text-sm">
          ❌ {erroItens}
        </div>
      )}

      {itens && !erroItens && (
        <div className="bg-green-950 border border-green-800 rounded-lg p-3 text-green-300 text-sm space-y-1">
          <p>✅ Conectado via {config?.edgeUrl ? 'Edge Function (lnf-api)' : 'Power Automate'}</p>
          <p className="text-zinc-400">
            {Object.keys(itens).length} fornecedores ·{' '}
            {Object.values(itens).reduce((acc, f) => acc + Object.keys(f).length, 0)} itens SAP
          </p>
        </div>
      )}

      <div className="bg-zinc-900 border border-zinc-700 rounded-lg p-3 text-xs text-zinc-500 space-y-1">
        <p className="font-medium text-zinc-400">Como funciona:</p>
        <p>• Quem guarda o secret do Supabase e <b>decide cada escrita</b> é a Edge Function
          <code className="mx-1">lnf-api</code> — nunca o browser.</p>
        <p>• O Power Automate é uma <b>alternativa</b> de transporte: hoje ele só repassa o
          corpo para a <code>lnf-api</code> e devolve a resposta. Só entra em uso quando a URL
          da Edge acima está vazia.</p>
        <p>• Mesmo contrato nos dois caminhos (op SELECT/UPSERT/DELETE); o campo "Usuário" vai
          no pedido e a <code>lnf-api</code> decide quem pode gravar.</p>
      </div>

      <CapturaFluxoUsuarios url={form.usuariosPaUrl ?? ''} />

      <DiagnosticoPa cfg={form} />

      <ImportarLnfFiles cfg={form} />
    </div>
  )
}

// ── A chave de dev vale? ─────────────────────────────────────────────────────

function textoChaveDev(r: ResultadoChaveDev, usuario: string, salvo: boolean): { cor: string; texto: string } {
  const verde = 'bg-green-950 border-green-800 text-green-300'
  const amarelo = 'bg-amber-950 border-amber-800 text-amber-300'
  const vermelho = 'bg-red-950 border-red-800 text-red-300'
  const naoGuardada = salvo ? ' O resto foi salvo, mas a chave não foi guardada.' : ''
  switch (r.estado) {
    case 'ok':
      return { cor: verde, texto: `✅ Chave de dev válida para ${usuario}: nível 3 liberado.` }
    case 'ausente':
      return { cor: amarelo, texto: '⚠️ Sem chave de dev: o nível 3 não vale.' }
    case 'errada':
      return {
        cor: vermelho,
        texto:
          '❌ Chave de dev incorreta.' +
          (r.restantes == null
            ? ''
            : r.restantes === 1
              ? ' Resta 1 tentativa antes do bloqueio.'
              : ` Restam ${r.restantes} tentativas antes do bloqueio.`) +
          naoGuardada,
      }
    case 'bloqueada':
      return {
        cor: vermelho,
        texto: `🔒 A chave de dev de ${usuario} está bloqueada por tentativas erradas. Nem a certa vale até apagar a linha do usuário na tabela dev_chave, no Supabase.${naoGuardada}`,
      }
    case 'desligada':
      return { cor: amarelo, texto: '⚠️ A lnf-api está sem LNF_CHAVE_DEV configurada: não há o que conferir.' }
    case 'recusada':
      return {
        cor: vermelho,
        texto: `❌ A lnf-api não conferiu a chave: "${usuario}" não é um usuário ativo de nível 3.`,
      }
    case 'falha':
      return { cor: amarelo, texto: `⚠️ Não consegui conferir a chave de dev. ${r.detalhe}` }
  }
}

function StatusChaveDev({
  resultado,
  conferindo,
  salvo,
  temChave,
  usuario,
  onConferir,
}: {
  resultado: ResultadoChaveDev | null
  conferindo: boolean
  salvo: boolean
  temChave: boolean
  usuario: string
  onConferir: () => void
}) {
  const t = resultado && !conferindo ? textoChaveDev(resultado, usuario.trim() || '(sem usuário)', salvo) : null
  return (
    <div className="-mt-2 space-y-2" aria-live="polite">
      {t && <div className={`border rounded-lg p-3 text-sm ${t.cor}`}>{t.texto}</div>}
      {!t && (
        <div className="flex items-center gap-3 text-xs text-gray-500">
          <button
            onClick={onConferir}
            disabled={conferindo || !temChave}
            className="px-2.5 py-1 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 rounded text-zinc-300"
          >
            {conferindo ? 'Conferindo...' : 'Conferir chave'}
          </button>
          <span>{temChave ? 'Ainda não conferida.' : 'Sem chave: o nível 3 não vale.'}</span>
        </div>
      )}
    </div>
  )
}

// ── Captura da resposta do fluxo de usuários ─────────────────────────────────
// Chama o fluxo com um usuario@tenant qualquer e mostra a resposta crua (status,
// content-type, corpo), com botão de copiar — para conhecer o formato real e
// então ajustar o tratamento em services/usuariosPa.ts.
function CapturaFluxoUsuarios({ url }: { url: string }) {
  const [aberto, setAberto] = useState(false)
  const [usuario, setUsuario] = useState('')
  const [tenant, setTenant] = useState(TENANT_PADRAO)
  const [busy, setBusy] = useState(false)
  const [saida, setSaida] = useState<string | null>(null)
  const [copiado, setCopiado] = useState(false)

  async function chamar() {
    setBusy(true)
    setCopiado(false)
    const alvo = `${usuario.trim()}@${tenant.trim().replace(/^@/, '')}`
    try {
      const r = await chamarFluxoUsuarios(url.trim(), alvo)
      let corpo = r.texto
      try {
        corpo = JSON.stringify(JSON.parse(r.texto), null, 2)
      } catch {
        /* não é JSON: mostra como veio */
      }
      setSaida(
        `pedido: ${JSON.stringify({ usuario: alvo })}\n` +
          `status: ${r.status} · ${r.contentType || 'sem content-type'} · ${r.ms} ms\n\n` +
          corpo,
      )
    } catch (e) {
      // TypeError aqui costuma ser CORS: o fluxo não liberou o navegador.
      setSaida(`pedido: ${JSON.stringify({ usuario: alvo })}\nfalhou: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  async function copiar() {
    if (!saida) return
    try {
      await navigator.clipboard.writeText(saida)
      setCopiado(true)
    } catch {
      /* sem clipboard: dá pra selecionar o texto à mão */
    }
  }

  return (
    <div className="bg-zinc-900 border border-zinc-700 rounded-lg p-3 space-y-3 text-sm">
      <button onClick={() => setAberto(a => !a)} className="w-full text-left font-medium text-zinc-300">
        {aberto ? '▾' : '▸'} Capturar resposta do fluxo de usuários
      </button>
      {aberto && (
        <>
          {!url.trim() && (
            <p className="text-xs text-yellow-300">Preencha a URL do fluxo de busca de usuários acima.</p>
          )}
          <div className="flex gap-2">
            <input
              value={usuario}
              onChange={e => setUsuario(e.target.value)}
              placeholder="username"
              className="input flex-1"
            />
            <input
              value={tenant}
              onChange={e => setTenant(e.target.value)}
              placeholder="tenant"
              className="input flex-1"
            />
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => void chamar()}
              disabled={busy || !url.trim() || !usuario.trim()}
              className="flex-1 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-white py-2 rounded-lg"
            >
              {busy ? 'Chamando...' : 'Chamar fluxo'}
            </button>
            <button
              onClick={() => void copiar()}
              disabled={!saida}
              className="flex-1 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-white py-2 rounded-lg"
            >
              {copiado ? 'Copiado ✓' : 'Copiar resposta'}
            </button>
          </div>
          {saida && (
            <pre className="text-[11px] text-zinc-300 bg-black/40 rounded p-2 max-h-96 overflow-auto whitespace-pre-wrap break-all select-all">
              {saida}
            </pre>
          )}
        </>
      )}
    </div>
  )
}

// ── Diagnóstico do Power Automate ────────────────────────────────────────────
// Mostra o par pedido/resposta de cada chamada ao fluxo.
//
// Existe porque com "Entradas e Saídas Seguras" ligada na ação do fluxo, o
// histórico de execução do Power Automate marca a run como bem-sucedida e
// esconde exatamente os dois corpos. Deste lado nada é escondido.
//
// A URL do fluxo não aparece aqui de propósito: ela carrega a chave de
// invocação, e este painel foi feito pra ser copiado e colado.
function DiagnosticoPa({ cfg }: { cfg: Config }) {
  const [aberto, setAberto] = useState(false)
  const [expandida, setExpandida] = useState<number | null>(null)
  const [copiado, setCopiado] = useState(false)
  const [testando, setTestando] = useState(false)
  const [resultado, setResultado] = useState<{ ok: boolean; detalhe: string } | null>(null)

  const chamadas = useSyncExternalStore(observarPa, lerChamadasPa)

  // Testa o Power Automate ESPECIFICAMENTE, mesmo quando a Edge Function é o
  // transporte ativo: monta uma instância só com a paUrl (edgeUrl vazia), então
  // o serviço usa o caminho do PA. A chamada também entra na lista abaixo.
  async function testarPa() {
    setResultado(null)
    if (!cfg.paUrl?.trim()) {
      setResultado({ ok: false, detalhe: 'Preencha a URL do Power Automate em Configurações.' })
      return
    }
    setTestando(true)
    try {
      const sb = new SupabaseService({ paUrl: cfg.paUrl, usuario: cfg.usuario })
      const r = await sb.diagnosticar()
      setResultado({ ok: r.ok, detalhe: r.detalhe })
    } catch (e) {
      setResultado({ ok: false, detalhe: (e as Error).message })
    } finally {
      setTestando(false)
    }
  }

  async function copiar() {
    try {
      await navigator.clipboard.writeText(relatorioPa())
      setCopiado(true)
      setTimeout(() => setCopiado(false), 2000)
    } catch {
      /* clipboard bloqueada: o texto continua visível na tela */
    }
  }

  return (
    <div className="bg-zinc-900 border border-zinc-700 rounded-lg overflow-hidden">
      <button
        onClick={() => setAberto(v => !v)}
        className="w-full flex items-center justify-between px-3 py-2.5 text-sm text-zinc-300 hover:bg-zinc-800/60 transition-colors"
      >
        <span className="font-medium">
          🔍 Diagnóstico do Power Automate
          {chamadas.length > 0 && (
            <span className="ml-2 text-xs text-zinc-500">({chamadas.length})</span>
          )}
        </span>
        <span className="text-zinc-500">{aberto ? '▲' : '▼'}</span>
      </button>

      {aberto && (
        <div className="p-3 border-t border-zinc-800 space-y-3">
          <p className="text-xs text-zinc-500">
            Cada chamada ao fluxo, com o corpo enviado e o corpo recebido — o que a opção
            "Entradas e Saídas Seguras" esconde do histórico do Power Automate. Fica só nesta
            aba e some ao recarregar a página. A URL do fluxo não é registrada.
          </p>

          <div className="space-y-2">
            <button
              onClick={() => void testarPa()}
              disabled={testando || !cfg.paUrl?.trim()}
              className="w-full bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-sm font-medium py-2 rounded-lg transition-colors"
            >
              {testando ? 'Testando o Power Automate...' : 'Testar o Power Automate agora'}
            </button>
            <p className="text-xs text-zinc-600">
              Força uma leitura pelo Power Automate mesmo com a Edge Function ativa — para
              conferir se o fluxo está no ar e repassando para a <code>lnf-api</code>.
            </p>
            {resultado && (
              <div
                className={
                  'rounded-lg p-2.5 text-sm border ' +
                  (resultado.ok
                    ? 'bg-green-950 border-green-800 text-green-300'
                    : 'bg-red-950 border-red-800 text-red-300')
                }
              >
                {resultado.ok ? '✅ Power Automate OK' : '❌ Power Automate falhou'} —{' '}
                <span className="text-zinc-400">{resultado.detalhe}</span>
              </div>
            )}
          </div>

          <div className="flex gap-2">
            <button
              onClick={() => void copiar()}
              disabled={chamadas.length === 0}
              className="flex-1 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-white text-sm py-2 rounded-lg transition-colors"
            >
              {copiado ? '✅ Copiado' : 'Copiar tudo'}
            </button>
            <button
              onClick={limparChamadasPa}
              disabled={chamadas.length === 0}
              className="flex-1 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-white text-sm py-2 rounded-lg transition-colors"
            >
              Limpar
            </button>
          </div>

          {chamadas.length === 0 ? (
            <p className="text-xs text-zinc-600 text-center py-3">
              Nenhuma chamada ainda nesta sessão.
            </p>
          ) : (
            <div className="border border-zinc-800 rounded-lg divide-y divide-zinc-800">
              {chamadas.map(c => (
                <LinhaPa
                  key={c.id}
                  chamada={c}
                  aberta={expandida === c.id}
                  onToggle={() => setExpandida(v => (v === c.id ? null : c.id))}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function LinhaPa({
  chamada,
  aberta,
  onToggle,
}: {
  chamada: PaCall
  aberta: boolean
  onToggle: () => void
}) {
  const c = chamada
  // HTTP 200 com erro no corpo é o caso que importa: o status engana, o corpo não.
  const cor = c.erro ? 'text-red-300' : c.status >= 200 && c.status < 300 ? 'text-zinc-300' : 'text-amber-300'

  return (
    <div>
      <button
        onClick={onToggle}
        className="w-full flex items-center justify-between gap-2 px-3 py-2 text-sm hover:bg-zinc-800/60 transition-colors text-left"
      >
        <span className={`font-mono ${cor} truncate`}>
          {c.erro ? '❌' : '✅'} {c.op} {c.tabela}
        </span>
        <span className="text-xs text-zinc-500 font-mono shrink-0">
          {c.status || '—'} · {c.ms}ms · {c.quando.toLocaleTimeString()}
        </span>
      </button>

      {aberta && (
        <div className="px-3 pb-3 space-y-2">
          {c.erro && (
            <div className="bg-red-950 border border-red-800 rounded p-2 text-xs text-red-300 whitespace-pre-wrap">
              {c.erro}
            </div>
          )}
          <Bloco titulo="Enviado" texto={c.pedido} />
          <Bloco titulo="Recebido" texto={c.resposta || '(corpo vazio)'} />
        </div>
      )}
    </div>
  )
}

function Bloco({ titulo, texto }: { titulo: string; texto: string }) {
  return (
    <div>
      <p className="text-xs text-zinc-500 mb-1">{titulo}</p>
      <pre className="bg-zinc-950 border border-zinc-800 rounded p-2 text-xs text-zinc-400 overflow-x-auto max-h-60 whitespace-pre-wrap break-all">
        {resumir(texto)}
      </pre>
    </div>
  )
}

// ── Importação única LNF-files → Supabase ────────────────────────────────────
function ImportarLnfFiles({ cfg }: { cfg: Config }) {
  const [aberto, setAberto] = useState(false)
  const [ghToken, setGhToken] = useState('')
  const [owner, setOwner] = useState(IMPORT_DEFAULTS.owner)
  const [repo, setRepo] = useState(IMPORT_DEFAULTS.repo)
  const [rodando, setRodando] = useState(false)
  const [resultados, setResultados] = useState<ImportStepResult[]>([])
  const [erro, setErro] = useState<string | null>(null)

  async function importar() {
    setErro(null)
    if (!cfg.edgeUrl && !cfg.paUrl) {
      setErro('Preencha a URL da Edge Function (ou a do Power Automate) acima antes de importar.')
      return
    }
    if (!ghToken.trim()) {
      setErro('Informe um GitHub token com leitura do LNF-files.')
      return
    }
    if (
      !window.confirm(
        'Importar os dados do LNF-files para o Supabase? É um upsert (não apaga o ' +
          'que já existe, mas sobrescreve linhas com o mesmo identificador).',
      )
    ) {
      return
    }

    setRodando(true)
    setResultados([])
    try {
      const sb = new SupabaseService(cfg)
      const gh = new GitHubService(ghToken.trim(), owner.trim(), repo.trim())
      await importarLnfFiles(
        sb,
        gh,
        { ...IMPORT_DEFAULTS, owner: owner.trim(), repo: repo.trim() },
        r => setResultados(prev => [...prev, r]),
      )
    } catch (e) {
      setErro((e as Error).message)
    } finally {
      setRodando(false)
    }
  }

  return (
    <div className="bg-zinc-900 border border-zinc-700 rounded-lg overflow-hidden">
      <button
        onClick={() => setAberto(v => !v)}
        className="w-full flex items-center justify-between px-3 py-2.5 text-sm text-zinc-300 hover:bg-zinc-800/60 transition-colors"
      >
        <span className="font-medium">⚙️ Importar do LNF-files (uso único)</span>
        <span className="text-zinc-500">{aberto ? '▲' : '▼'}</span>
      </button>

      {aberto && (
        <div className="p-3 border-t border-zinc-800 space-y-3">
          <p className="text-xs text-zinc-500">
            Puxa forn.json, itens.json, centros.json, usersList.json e termos_globais.json do
            GitHub e faz upsert no Supabase (pela Edge Function <code>lnf-api</code>, ou pelo
            Power Automate se só ele estiver configurado). Use quando o LNF-files tiver dados
            mais novos que o banco. Fornecedores são importados antes dos materiais (FK).
          </p>

          <Field label="GitHub Token (leitura do LNF-files)">
            <input
              type="password"
              value={ghToken}
              onChange={e => setGhToken(e.target.value)}
              placeholder="github_pat_... (não é salvo)"
              className="input"
            />
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field label="Owner">
              <input value={owner} onChange={e => setOwner(e.target.value)} className="input" />
            </Field>
            <Field label="Repositório">
              <input value={repo} onChange={e => setRepo(e.target.value)} className="input" />
            </Field>
          </div>

          <button
            onClick={() => void importar()}
            disabled={rodando}
            className="w-full bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-white font-medium py-2.5 rounded-lg transition-colors"
          >
            {rodando ? 'Importando...' : 'Importar agora'}
          </button>

          {erro && (
            <div className="bg-red-950 border border-red-800 rounded-lg p-3 text-red-300 text-sm">
              ❌ {erro}
            </div>
          )}

          {resultados.length > 0 && (
            <div className="border border-zinc-800 rounded-lg divide-y divide-zinc-800">
              {resultados.map(r => (
                <div key={r.etapa} className="flex items-center justify-between px-3 py-2 text-sm">
                  <span className={r.ok ? 'text-zinc-300' : 'text-red-300'}>
                    {r.ok ? '✅' : '❌'} {r.etapa}
                  </span>
                  <span className="text-xs text-zinc-500 font-mono">
                    {r.ok ? `${r.linhas} linha(s)` : r.detalhe}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <label className="block text-sm text-zinc-400 mb-1.5">{label}</label>
      {children}
    </div>
  )
}
