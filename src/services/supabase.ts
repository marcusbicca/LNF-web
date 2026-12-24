// ─────────────────────────────────────────────────────────────────────────────
// SupabaseService — camada de dados do LNF-Web sobre o Postgres do Supabase
// (PostgREST). O transporte padrão hoje é a Edge Function lnf-api (campo
// "URL da Edge Function" + chave x-lnf-chave): é ela que guarda o secret
// (service_role) e DECIDE cada escrita (barrarEscrita). O secret NUNCA vai
// para o browser — o Supabase bloqueia isso.
//
// O fluxo do Power Automate continua como OPÇÃO (campo "URL do Power
// Automate"): hoje ele é só um HTTP que repassa o corpo para a lnf-api e
// devolve a resposta — não guarda mais credencial de banco nem decide nada.
// Serve para verificar se o caminho pelo PA está no ar. Se a URL da Edge
// estiver preenchida, ela vence (ver `viaEdge`).
//
// Substitui o antigo GitHubService (que lia/gravava os JSONs do LNF-files). Em
// vez de arquivos, os dados vivem em tabelas:
//
//   itens.json           ↔  materiais        (PK fornecedor+codigo)
//   forn.json            ↔  fornecedores     (PK nome)
//   usersList.json       ↔  usuarios         (PK username)
//   centros.json         ↔  centros          (PK centro)
//   termos_globais.json  ↔  termos_globais   (surrogate id)
//
// A leitura (lerArquivo) RECONSTRÓI o shape JSON legado que as telas já
// consomem — assim Mapeamento/Cadastros continuam funcionando quase sem
// mudança. A escrita passa a ser POR LINHA (upsert/delete), o que elimina por
// construção o truncamento de arquivo inteiro que causava perda de dados.
//
// Mapeamento coluna↔chave espelha o lado C# (SupabaseSync/SupabaseStore do
// LNF-Coreon), para que os dois produzam/consumam exatamente o mesmo formato.
//
// Config: "URL da Edge Function" (+ chave) ou, como alternativa, "URL do Power
// Automate". Ficam só no localStorage do navegador — não são chave secreta do
// banco: são endpoints. Quem valida o usuário e autoriza a escrita é a lnf-api,
// em ambos os caminhos (pelo PA, ela é chamada por baixo).
//
// Contrato (idêntico ao lado C#, e o mesmo pela Edge ou pelo PA): recebe um JSON
//   { op:"SELECT"|"UPDATE"|"UPSERT"|"DELETE"|"OPENAPI", tabela, query|linhas|conflito|filtro, usuario }
// e devolve o corpo da API do Supabase (para SELECT, o array de linhas).
// ─────────────────────────────────────────────────────────────────────────────

import { registrarChamadaPa, marcarErroPa } from './paLog'

// Versão do LNF-web, embutida pelo Vite a partir do package.json (ver
// vite.config.ts: define __APP_VERSION__). Carimbada em 'cli' nas chamadas.
declare const __APP_VERSION__: string
const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0'

export interface FileResult {
  data: unknown
  sha: string
}

type Row = Record<string, unknown>

// ── helpers de coerção (espelham os builders C#) ─────────────────────────────
function arr(v: unknown): string[] {
  return Array.isArray(v) ? v.map(x => String(x)) : []
}
function boolp(v: unknown): boolean {
  return v === true
}
function strOrNull(v: unknown): string | null {
  if (v == null) return null
  const s = String(v)
  return s === '' ? null : s
}
function numOr0(v: unknown): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''))
  return Number.isFinite(n) ? n : 0
}
function obj(v: unknown): Row {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {}
}

// Só dígitos, 14 posições — mesma normalização do Coreon (FornecedorService),
// pra que o CNPJ gravado case com o lookup por CNPJ.
function cnpjNorm(v: unknown): string | null {
  const d = String(v ?? '').replace(/\D/g, '')
  if (!d) return null
  return d.length < 14 ? d.padStart(14, '0') : d
}

// Raízes = 8 primeiros dígitos dos CNPJs, unidas às informadas explicitamente.
// É o que o Coreon usa como fallback quando a filial exata não está cadastrada,
// então derivar aqui evita cadastro com CNPJ e sem raiz (fornecedor que "some"
// pra filiais novas). As informadas são preservadas: existe raiz cadastrada sem
// CNPJ de filial correspondente.
function raizes(informadas: unknown, cnpjs: unknown): string[] {
  const out: string[] = []
  const add = (r: string) => {
    if (r.length === 8 && !out.includes(r)) out.push(r)
  }
  for (const v of arr(informadas)) add(String(v).replace(/\D/g, '').slice(0, 8))
  for (const v of arr(cnpjs)) {
    const n = cnpjNorm(v)
    if (n) add(n.slice(0, 8))
  }
  return out
}

// Serialização canônica (chaves ordenadas) para diff estável de linhas.
function canon(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']'
  if (typeof v === 'object') {
    const keys = Object.keys(v as Row).sort()
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canon((v as Row)[k])).join(',') + '}'
  }
  return JSON.stringify(v)
}

// ── builders legado → linha (mesma ordem/colunas do lado C#) ─────────────────
// Regra do PostgREST: num upsert em lote todas as linhas precisam ter o MESMO
// conjunto de chaves — por isso os builders SEMPRE emitem todas as colunas.

export function buildFornRow(nome: string, o: Row): Row {
  const cnpjs = arr(o.cnpjs)
    .map(cnpjNorm)
    .filter((c): c is string => c !== null)
  return {
    nome,
    raiz_cnpjs: raizes(o.raizCNPJs, cnpjs),   // derivadas dos CNPJs, sempre
    cnpjs,
    lifnrs: arr(o.lifnrs),
    ordem: numOr0(o.ordem),
    info_xprod: boolp(o.infoXprod),
    ref_coluna: strOrNull(o.refColuna),
    ref_universal: strOrNull(o.refUniversal),
    from_umb_column: strOrNull(o.fromUMBColumn),
    date_format: strOrNull(o.dateFormat),
    frete_com_ipi: boolp(o.freteComIPI),
    generic_lote_forn: boolp(o.genericLoteForn),
    peinh1000_por_decimais: boolp(o.peinh1000PorDecimais),
    forcar_peinh1000: boolp(o.forcarPeinh1000),
    preco_nf_ja_convertido: boolp(o.precoNfJaConvertido),
    buscar_ref_no_xprod: boolp(o.buscarRefNoXprod),
    skip_refs: arr(o.skipRefs),
    termos: obj(o.termos),
  }
}

export function buildMaterialRow(fornecedor: string, codigo: string, item: Row): Row {
  return {
    fornecedor,
    codigo,
    descricao: item.descricao == null ? null : String(item.descricao),
    referencias: obj(item.referencias),
    alias_referencias: obj(item.aliasReferencias),
    umb_migo: item.UmbMigo == null ? null : String(item.UmbMigo),
  }
}

export function buildCentroRow(centro: string, c: Row): Row {
  const row: Row = {
    centro,
    generic_lote: strOrNull(c.GenericLote),
    generic_val: strOrNull(c.GenericVal),
    generic_lote_items: arr(c.GenericLoteItems),
    ceps: arr(c.Ceps),
    cnpjs: arr(c.Cnpjs),
    forn_overrides: obj(c.FornOverrides),
    centro_pardini: boolp(c.CentroPardini),
  }
  // empresa e zebra_caminhos historicamente NÃO iam no corpo (o upsert só toca
  // colunas presentes, então omiti-las preservava). Agora o LNF-web edita as
  // duas: quando a tela as fornece explicitamente (chave presente no objeto),
  // entram no corpo; quando não (outros chamadores), continuam preservadas por
  // omissão. O editor de Zebra preserva o sub-objeto 'layouts' de cada
  // impressora (as coordenadas de ZPL), mexendo só em nome/caminho/dpi/escuridão.
  if ('Empresa' in c) row.empresa = strOrNull(c.Empresa)
  if ('ZebraCaminhos' in c) row.zebra_caminhos = Array.isArray(c.ZebraCaminhos) ? c.ZebraCaminhos : []
  return row
}

export function buildUsuarioRow(username: string, u: Row): Row {
  return {
    username,
    // 'nome' chegou na 0011 e nunca foi mapeado aqui — a tela não o mostrava
    // nem o gravava. Não era destrutivo (o upsert do PostgREST só toca as
    // colunas presentes no corpo, então a ausência PRESERVAVA o valor), mas
    // deixava a coluna invisível e ineditável pelo LNF-web.
    nome: u.nome == null ? null : String(u.nome),
    centros: arr(u.centros),
    nivel_adm: numOr0(u.nivelAdm),
    acessos: obj(u.acessos),
    // 'ativo' só entra quando a tela o carrega (dev): a lnf-api esconde a
    // coluna de todo o resto, então um não-dev nunca tem esse campo para
    // enviar — e mesmo que enviasse, a função recusa. Ausente = o upsert
    // preserva o valor atual (só toca as colunas presentes no corpo).
    ...(typeof u.ativo === 'boolean' ? { ativo: u.ativo } : {}),
  }
}

// ── linha → shape legado (para lerArquivo) ───────────────────────────────────
function fornRowToLegacy(r: Row): Row {
  return {
    raizCNPJs: arr(r.raiz_cnpjs),
    cnpjs: arr(r.cnpjs),
    lifnrs: arr(r.lifnrs),
    ordem: numOr0(r.ordem),
    infoXprod: boolp(r.info_xprod),
    refColuna: r.ref_coluna ?? '',
    refUniversal: r.ref_universal ?? '',
    fromUMBColumn: r.from_umb_column ?? '',
    dateFormat: r.date_format ?? '',
    freteComIPI: boolp(r.frete_com_ipi),
    genericLoteForn: boolp(r.generic_lote_forn),
    peinh1000PorDecimais: boolp(r.peinh1000_por_decimais),
    forcarPeinh1000: boolp(r.forcar_peinh1000),
    precoNfJaConvertido: boolp(r.preco_nf_ja_convertido),
    buscarRefNoXprod: boolp(r.buscar_ref_no_xprod),
    skipRefs: arr(r.skip_refs),
    termos: obj(r.termos),
  }
}

function materialRowToLegacy(r: Row): Row {
  const item: Row = {
    referencias: obj(r.referencias),
    descricao: r.descricao ?? '',
  }
  const alias = obj(r.alias_referencias)
  if (Object.keys(alias).length) item.aliasReferencias = alias
  if (r.umb_migo != null && String(r.umb_migo) !== '') item.UmbMigo = String(r.umb_migo)
  return item
}

function centroRowToLegacy(r: Row): Row {
  return {
    GenericLote: String(r.generic_lote ?? 'N'),
    GenericVal: String(r.generic_val ?? '31.12.2099'),
    GenericLoteItems: arr(r.generic_lote_items),
    Ceps: arr(r.ceps),
    Cnpjs: arr(r.cnpjs),
    FornOverrides: obj(r.forn_overrides),
    CentroPardini: boolp(r.centro_pardini),

    // A empresa dona do centro. Vinha sendo descartada aqui, o que deixava o
    // LNF-web incapaz de responder "de qual cliente é este centro" sem voltar
    // ao banco. Ver empresaDoCentro, que aplica os três degraus da regra.
    //
    // O buildCentroRow continua NÃO enviando esta coluna, e é de propósito: o
    // upsert do PostgREST só toca as colunas presentes no corpo, então omiti-la
    // PRESERVA o que está lá. Quem edita empresa é a tela de centros do Coreon.
    Empresa: String(r.empresa ?? ''),

    // Os caminhos de impressora Zebra do centro, também da 0011 e também
    // nunca mapeados. Vêm para a tela poder MOSTRAR o que está configurado.
    //
    // Como o Empresa, o buildCentroRow NÃO os envia — e pelo mesmo motivo,
    // que aqui pesa mais: é configuração de máquina, escrita pela tela de
    // centros do Coreon, e um round-trip por um formulário genérico teria
    // tudo para achatá-la. Omitir do corpo faz o upsert preservar.
    ZebraCaminhos: r.zebra_caminhos ?? [],
  }
}

function usuarioRowToLegacy(r: Row): Row {
  const base: Row = {
    nome: String(r.nome ?? ''),
    centros: arr(r.centros),
    nivelAdm: numOr0(r.nivel_adm),
    acessos: obj(r.acessos),
  }
  // 'ativo' só chega quando quem lê é dev — a lnf-api remove a coluna da
  // resposta para todo o resto. A presença dela É o sinal de que a tela pode
  // gerir o campo; ausente, o Cadastros nem mostra o controle.
  if (typeof r.ativo === 'boolean') base.ativo = r.ativo
  return base
}

// ── mapa arquivo → tabela ────────────────────────────────────────────────────
function basename(path: string): string {
  const i = path.lastIndexOf('/')
  return i >= 0 ? path.slice(i + 1) : path
}

const FILE_TO_TABLE: Record<string, string> = {
  'itens.json': 'materiais',
  'forn.json': 'fornecedores',
  'usersList.json': 'usuarios',
  'centros.json': 'centros',
  'termos_globais.json': 'termos_globais',
}

function tabelaDoPath(path: string): string {
  const t = FILE_TO_TABLE[basename(path)]
  if (!t) throw new Error(`Arquivo sem tabela mapeada no Supabase: ${basename(path)}`)
  return t
}

// Ordem de paginação por tabela (paging determinístico via limit/offset).
const ORDER_BY: Record<string, string> = {
  materiais: 'fornecedor,codigo',
  fornecedores: 'nome',
  usuarios: 'username',
  centros: 'centro',
  termos_globais: 'is_fim,ordem',
}

// Snapshot cru por tabela (populado na leitura, usado no diff da escrita).
// Módulo-level: sobrevive à criação de novas instâncias do serviço entre a
// leitura (carregar) e a escrita (gravar).
const snapshots = new Map<string, Map<string, Row>>()

// ── cache de leitura (padrão Coreon: só rele se a tabela mudou) ──────────────
// Guarda os dados já buscados por (tabela|query) + a watermark (max updated_at).
// Ao abrir a página, uma leitura mínima (1 linha) confere a watermark; se não
// mudou, serve do cache — evita puxar a tabela inteira toda vez. Só vale pra
// tabelas com updated_at; escrita da própria web invalida o cache da tabela.
// Módulo-level: sobrevive à navegação entre páginas (mesma sessão do SPA).
const CACHEAVEIS = new Set(['fornecedores', 'materiais', 'centros', 'usuarios'])
const cacheLeitura = new Map<string, { wm: string; rows: Row[] }>()

function pkMateriais(r: Row): string {
  return String(r.fornecedor) + '|||' + String(r.codigo)
}

// A resposta do fluxo do PA é o corpo cru da API. Alguns fluxos devolvem o
// JSON como string, ou embrulhado ({body|value|data}). Estes helpers toleram
// as variações comuns.
function parseJson(txt: string): unknown {
  const t = (txt ?? '').trim()
  if (!t) return null
  let p: unknown = JSON.parse(t)
  if (typeof p === 'string') {
    try {
      p = JSON.parse(p)
    } catch {
      /* era mesmo uma string */
    }
  }
  return p
}

function parseRows(txt: string): Row[] {
  const p = parseJson(txt)
  if (Array.isArray(p)) return p as Row[]
  if (p && typeof p === 'object') {
    const o = p as Record<string, unknown>
    for (const k of ['body', 'value', 'data']) if (Array.isArray(o[k])) return o[k] as Row[]
    // objeto de erro do PostgREST/PA
    if (o.message || o.error)
      throw new Error(String(o.message ?? o.error))
  }
  throw new Error('Resposta do Power Automate não é uma lista de linhas.')
}

// O que o transporte precisa saber. Um subconjunto de Config, e não Config
// inteira, para o ImportarLnfFiles poder montar isto a partir do formulário
// antes mesmo de salvar.
export interface TransporteConfig {
  paUrl?: string
  edgeUrl?: string
  edgeChave?: string
  usuario?: string
  // Chave de dev: sem ela, a lnf-api trata o nível 3 como nível 2.
  chaveDev?: string
}

// O veredito da lnf-api sobre a chave de dev (op DEV_CHAVE).
//   recusada = o usuário não é nível 3 ativo no cadastro (ela não diz por quê);
//   falha    = não deu para conferir (rede, URL, código da Edge).
export type ResultadoChaveDev =
  | { estado: 'ok' | 'ausente' | 'bloqueada' | 'desligada' | 'recusada' }
  | { estado: 'errada'; restantes: number | null }
  | { estado: 'falha'; detalhe: string }

export class SupabaseService {
  private paUrl: string
  private edgeUrl: string
  private edgeChave: string
  private usuario: string
  private chaveDev: string
  private configurado: boolean

  constructor(cfg: TransporteConfig) {
    this.paUrl = (cfg?.paUrl ?? '').trim()
    this.edgeUrl = (cfg?.edgeUrl ?? '').trim()
    this.edgeChave = (cfg?.edgeChave ?? '').trim()
    this.usuario = (cfg?.usuario ?? '').trim()
    this.chaveDev = (cfg?.chaveDev ?? '').trim()
    this.configurado = !!this.edgeUrl || !!this.paUrl
  }

  // ── qual dos dois caminhos ───────────────────────────────────────────────
  //
  // A Edge Function ganha quando está preenchida; sem ela, o fluxo do PA.
  //
  // A escolha é de CONFIGURAÇÃO, não de tempo de execução: uma chamada que
  // falha na Edge NÃO é repetida no PA. Duas razões, e as duas pesam:
  //
  //   • repetir uma escrita noutro transporte pode gravar duas vezes. O UPSERT
  //     é idempotente, mas o DELETE e o RPC não são;
  //   • fallback silencioso esconde justamente o que se quer enxergar enquanto
  //     a Edge está em teste. Erro dela tem que aparecer na tela.
  //
  // Para voltar ao PA, esvazie a URL da Edge em Configurações — vale na hora.
  private get viaEdge(): boolean {
    return !!this.edgeUrl
  }

  /** Nome do transporte em uso — para mensagens de erro e diagnóstico. */
  get transporte(): 'Edge Function' | 'Power Automate' {
    return this.viaEdge ? 'Edge Function' : 'Power Automate'
  }

  private assertConfigurado(): void {
    if (!this.configurado)
      throw new Error(
        'Configure a URL da Edge Function (ou a do Power Automate) em ' +
          'Configurações e clique em Salvar.',
      )
  }

  // Transporte único: POST para o fluxo do PA (que segura o secret), que executa
  // a operação no Supabase e devolve o corpo da API. Mesmo contrato do C#.
  //
  // Toda chamada entra no paLog. É o único lugar onde dá pra ver o par
  // pedido/resposta quando o fluxo está com "Entradas e Saídas Seguras" ligada
  // — nesse modo o histórico do Power Automate marca a run como bem-sucedida e
  // esconde justamente os dois corpos.
  private async pa(payload: Record<string, unknown>): Promise<string> {
    this.assertConfigurado()
    // Carimba a versão do LNF-web em 'cli', como o Coreon faz no módulo. Começa
    // com "web " de propósito: a lnf-api identifica o LNF-web por esse prefixo e
    // NÃO o submete ao mínimo de versão do Coreon (é ferramenta do dono).
    if (payload.cli === undefined) payload = { ...payload, cli: `web ${APP_VERSION}` }
    const corpo = JSON.stringify(payload)
    const t0 = Date.now()

    // Mesmo corpo nos dois caminhos: a Edge Function foi escrita para receber
    // exatamente o que o fluxo recebia. O que muda é o endereço e um cabeçalho.
    const alvo = this.viaEdge ? this.edgeUrl : this.paUrl
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.viaEdge) headers['x-lnf-chave'] = this.edgeChave

    // A chave de dev vai em cabeçalho na Edge. No PA ela vai no corpo, porque o
    // fluxo repassa só o corpo — mas o paLog registra 'corpo', sem a chave.
    let corpoEnvio = corpo
    if (this.chaveDev) {
      if (this.viaEdge) headers['x-lnf-dev'] = this.chaveDev
      else corpoEnvio = JSON.stringify({ ...payload, chaveDev: this.chaveDev })
    }

    let res: Response
    try {
      res = await fetch(alvo, {
        method: 'POST',
        headers,
        body: corpoEnvio,
      })
    } catch (e) {
      // Na Edge, "Failed to fetch" quase sempre é CORS ou URL errada — o
      // navegador não distingue os dois, e a função nem chega a ser alcançada.
      const msg =
        `Falha de conexão com ${this.transporte}: ` + (e as Error).message
      registrarChamadaPa({
        op: String(payload.op ?? '?'),
        tabela: String(payload.tabela ?? ''),
        pedido: corpo,
        status: 0,
        resposta: '',
        ms: Date.now() - t0,
        erro: msg,
      })
      throw new Error(msg)
    }

    const txt = await res.text()
    const call = registrarChamadaPa({
      op: String(payload.op ?? '?'),
      tabela: String(payload.tabela ?? ''),
      pedido: corpo,
      status: res.status,
      resposta: txt,
      ms: Date.now() - t0,
    })

    if (!res.ok) {
      // Os dois devolvem o httpStatus do Supabase, então isto já é a recusa do
      // banco — não há um "200 que na verdade falhou" pra desconfiar depois.
      //
      // Dois status são da própria Edge e não do banco, e vale reconhecê-los:
      // 401 é chave errada (ou ausente), 503 é LNF_CHAVE não configurada no
      // projeto. Sem esta nota, os dois chegam como "erro genérico do banco".
      let msg = `${this.transporte} ${res.status}: ${txt || res.statusText}`
      if (this.viaEdge && res.status === 401)
        msg += ' — confira o código em Configurações (cabeçalho x-lnf-chave).'
      if (this.viaEdge && res.status === 503)
        msg += ' — falta definir LNF_CHAVE nos secrets do projeto Supabase.'
      marcarErroPa(call.id, msg)
      throw new Error(msg)
    }
    return txt
  }

  /**
   * Diagnóstico do transporte ATUAL desta instância: um SELECT mínimo que
   * exercita a cadeia inteira (browser → transporte → lnf-api → Supabase → volta).
   * Para testar o Power Automate mesmo com a Edge Function ativa, construa uma
   * instância só com `paUrl` (deixando `edgeUrl` vazia) e chame isto — ela usa o
   * caminho do PA. A chamada entra no paLog como qualquer outra.
   */
  async diagnosticar(): Promise<{ ok: boolean; ms: number; transporte: string; detalhe: string }> {
    const t0 = Date.now()
    try {
      const txt = await this.pa({
        op: 'SELECT',
        tabela: 'app_control',
        query: 'select=id&limit=1',
        usuario: this.usuario,
      })
      const ms = Date.now() - t0
      let linhas = 0
      try {
        const arr = JSON.parse(txt)
        if (Array.isArray(arr)) linhas = arr.length
      } catch {
        /* 2xx com corpo não-JSON: raro; pa() já teria lançado num erro de fato */
      }
      return {
        ok: true,
        ms,
        transporte: this.transporte,
        detalhe: `respondeu ${linhas} linha(s) em ${ms}ms`,
      }
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, transporte: this.transporte, detalhe: (e as Error).message }
    }
  }

  // Pergunta à lnf-api se a chave de dev vale. Chave ERRADA conta para o
  // bloqueio do dev (5 seguidas); certa zera a contagem. Por isso só se chama
  // quando a pessoa pede, nunca sozinho ao abrir a tela.
  async conferirChaveDev(): Promise<ResultadoChaveDev> {
    if (!this.chaveDev) return { estado: 'ausente' }
    try {
      const r = JSON.parse(await this.pa({ op: 'DEV_CHAVE', usuario: this.usuario })) as {
        ok?: boolean
        bloqueada?: boolean
        desligada?: boolean
        restantes?: number
      }
      if (r.ok === true) return { estado: 'ok' }
      if (r.bloqueada) return { estado: 'bloqueada' }
      if (r.desligada) return { estado: 'desligada' }
      if (typeof r.restantes === 'number')
        return { estado: 'errada', restantes: r.restantes >= 0 ? r.restantes : null }
      return { estado: 'recusada' }
    } catch (e) {
      return { estado: 'falha', detalhe: (e as Error).message }
    }
  }

  // SELECT via PA (op=SELECT), numa chamada só. O teto de linhas é controlado
  // pelo "Max rows" do Supabase (mantido alto o bastante pros dados). usuario
  // vai junto (o fluxo valida quem pode ler).
  private async getAll(table: string, params: string): Promise<Row[]> {
    const order =
      ORDER_BY[table] && !params.includes('order=') ? `&order=${ORDER_BY[table]}` : ''
    const txt = await this.pa({
      op: 'SELECT',
      tabela: table,
      query: `${params}${order}`,
      usuario: this.usuario,
    })
    return parseRows(txt)
  }

  // Leitura com cache por watermark. Faz uma leitura mínima pra saber se a
  // tabela mudou; se a watermark bate com o cache, devolve o cache sem puxar a
  // tabela inteira. Só tabelas com updated_at (CACHEAVEIS); as demais caem no
  // getAll normal.
  //
  // A WATERMARK TEM DUAS METADES, E A SEGUNDA EXISTE POR UM MOTIVO CONCRETO.
  //
  // max(updated_at) sozinho NÃO enxerga remoção. Apagar uma linha não mexe no
  // updated_at de nenhuma que ficou — então a watermark não se move, o cache
  // "confere", e a lista continua mostrando o que já não existe. Era o que
  // fazia item apagado não sumir da tela: ele tinha sumido do banco.
  //
  // Só falhava às vezes porque a mesma aba invalida o cache ao apagar
  // (invalidarCache no del) e porque recarregar a página zera tudo. Sobrava o
  // caso real de todo dia: apagado noutra aba, noutra máquina, ou pelo Coreon.
  //
  // A outra metade é max(deleted_at) da tabela 'delecoes', que ganha uma linha
  // por DELETE via gatilho. Mesma fonte que o Coreon já usa pro sync dele.
  private async getAllCached(table: string, params: string): Promise<Row[]> {
    if (!CACHEAVEIS.has(table)) return this.getAll(table, params)

    const chave = table + '|' + params
    let wm = ''
    try {
      const top = await this.getAll(table, 'select=updated_at&order=updated_at.desc&limit=1')
      wm = top.length ? String(top[0].updated_at ?? '') : ''
    } catch {
      // Sem watermark (rede/coluna): não arrisca cache — lê normal.
      return this.getAll(table, params)
    }

    wm += '|' + (await this.ultimaDelecao(table))

    const hit = cacheLeitura.get(chave)
    if (hit && wm && hit.wm === wm) return hit.rows

    const rows = await this.getAll(table, params)
    if (wm) cacheLeitura.set(chave, { wm, rows })
    return rows
  }

  // Quando foi a última remoção nesta tabela. '' se ainda não houve.
  //
  // 'nao-sei' quando a consulta falha — tipicamente 'delecoes' ainda sem os
  // gatilhos, ou sem a tabela. Um valor diferente a cada chamada faria o cache
  // nunca acertar; um valor fixo e reconhecível deixa o cache funcionando como
  // antes, cego a remoções, que é o comportamento anterior e não uma piora.
  private async ultimaDelecao(table: string): Promise<string> {
    try {
      const r = await this.getAll(
        'delecoes',
        `select=deleted_at&tabela=eq.${encodeURIComponent(table)}` +
          '&order=deleted_at.desc&limit=1',
      )
      return r.length ? String(r[0].deleted_at ?? '') : ''
    } catch {
      return 'nao-sei'
    }
  }

  // Invalida o cache de leitura de uma tabela (após escrita da própria web).
  private invalidarCache(table: string): void {
    for (const k of cacheLeitura.keys()) if (k.startsWith(table + '|')) cacheLeitura.delete(k)
  }

  private async upsert(table: string, rows: Row[], onConflict: string | null): Promise<void> {
    if (rows.length === 0) return
    const chunk = 500
    for (let i = 0; i < rows.length; i += chunk) {
      const payload: Record<string, unknown> = {
        op: 'UPSERT',
        tabela: table,
        linhas: rows.slice(i, i + chunk),
        usuario: this.usuario,
      }
      if (onConflict) payload.conflito = onConflict
      await this.pa(payload)
    }
    this.invalidarCache(table)
  }

  private async del(table: string, filter: string): Promise<void> {
    await this.pa({ op: 'DELETE', tabela: table, filtro: filter, usuario: this.usuario })
    this.invalidarCache(table)
  }

  // UPDATE (PATCH) das linhas que casam com o filtro. Diferente do UPSERT: o
  // UPSERT cria uma linha nova quando a chave muda, o UPDATE MOVE a existente —
  // e é isso que dispara o "on update cascade" das FKs, levando os filhos junto
  // numa transação só. Exige o ramo "UPDATE" no fluxo do Power Automate.
  private async update(table: string, filter: string, valores: Row): Promise<void> {
    if (!filter) throw new Error('UPDATE sem filtro atingiria a tabela inteira.')
    await this.pa({
      op: 'UPDATE',
      tabela: table,
      linhas: [valores],
      filtro: filter,
      usuario: this.usuario,
    })
    this.invalidarCache(table)
  }

  // ── leitura: reconstrói o shape JSON legado a partir das tabelas ───────────
  async lerArquivo(path: string): Promise<FileResult> {
    const table = tabelaDoPath(path)
    const rows = await this.getAllCached(table, 'select=*')

    // Guarda snapshot cru para o diff da escrita (materiais).
    if (table === 'materiais') {
      const snap = new Map<string, Row>()
      for (const r of rows) snap.set(pkMateriais(r), r)
      snapshots.set('materiais', snap)
    }

    let data: unknown
    switch (table) {
      case 'materiais': {
        const root: Record<string, Record<string, Row>> = {}
        for (const r of rows) {
          const forn = String(r.fornecedor)
          const cod = String(r.codigo)
          if (!forn || !cod) continue
          ;(root[forn] ??= {})[cod] = materialRowToLegacy(r)
        }
        data = root
        break
      }
      case 'fornecedores': {
        const root: Record<string, Row> = {}
        for (const r of rows) {
          const nome = String(r.nome)
          if (nome) root[nome] = fornRowToLegacy(r)
        }
        data = root
        break
      }
      case 'usuarios': {
        const root: Record<string, Row> = {}
        for (const r of rows) {
          const u = String(r.username)
          if (u) root[u] = usuarioRowToLegacy(r)
        }
        data = root
        break
      }
      case 'centros': {
        const centros: Record<string, Row> = {}
        for (const r of rows) {
          const c = String(r.centro)
          if (c) centros[c] = centroRowToLegacy(r)
        }
        data = { Centros: centros }
        break
      }
      case 'termos_globais': {
        const gen: Row[] = []
        const fim: Row[] = []
        for (const r of rows) {
          const e = { Tipo: r.tipo, Texto: r.texto }
          if (boolp(r.is_fim)) fim.push(e)
          else gen.push(e)
        }
        data = { TermosGenericos: gen, FimTermos: fim }
        break
      }
      default:
        data = null
    }
    return { data, sha: 'sb-' + Date.now() }
  }

  // ── escrita de itens.json (materiais): diff por linha ──────────────────────
  // Só itens.json passa por aqui (AppContext.gravarItens / Mapeamento). Os
  // cadastros (forn/usuarios/centros) usam os métodos por entidade abaixo.
  async gravarArquivo(path: string, conteudo: unknown, _sha: string, _msg: string): Promise<string> {
    const table = tabelaDoPath(path)
    if (table !== 'materiais') {
      throw new Error(
        `gravarArquivo(${basename(path)}) não suportado — use os métodos de cadastro por entidade.`,
      )
    }

    const desejado = conteudo as Record<string, Record<string, Row>>

    // Snapshot: cache da leitura ou re-SELECT.
    let snap = snapshots.get('materiais')
    if (!snap) {
      snap = new Map<string, Row>()
      for (const r of await this.getAll('materiais', 'select=*')) snap.set(pkMateriais(r), r)
      snapshots.set('materiais', snap)
    }

    // Garante que os fornecedores referenciados existam (FK de materiais).
    const fornsDesejados = Object.keys(desejado)
    await this.garantirFornecedores(fornsDesejados)

    const upserts: Row[] = []
    const vivos = new Set<string>()
    for (const forn of fornsDesejados) {
      for (const [cod, item] of Object.entries(desejado[forn] ?? {})) {
        const row = buildMaterialRow(forn, cod, obj(item))
        const pk = forn + '|||' + cod
        vivos.add(pk)
        const atual = snap.get(pk)
        if (atual && materiaisIguais(row, atual)) continue
        upserts.push(row)
      }
    }

    const deletes: Array<{ forn: string; cod: string }> = []
    for (const [pk, r] of snap) {
      if (!vivos.has(pk)) deletes.push({ forn: String(r.fornecedor), cod: String(r.codigo) })
    }

    await this.upsert('materiais', upserts, 'fornecedor,codigo')
    for (const d of deletes) {
      await this.del(
        'materiais',
        `fornecedor=eq.${encodeURIComponent(d.forn)}&codigo=eq.${encodeURIComponent(d.cod)}`,
      )
    }

    // Atualiza o snapshot para o novo estado desejado.
    const novo = new Map<string, Row>()
    for (const forn of fornsDesejados) {
      for (const [cod, item] of Object.entries(desejado[forn] ?? {})) {
        novo.set(forn + '|||' + cod, buildMaterialRow(forn, cod, obj(item)))
      }
    }
    snapshots.set('materiais', novo)

    return 'sb-' + Date.now()
  }

  // Cria linhas-stub em fornecedores para nomes ainda inexistentes (no-op se já
  // existem). Necessário porque materiais tem FK → fornecedores(nome).
  private async garantirFornecedores(nomes: string[]): Promise<void> {
    if (nomes.length === 0) return
    const existentes = new Set<string>()
    for (const r of await this.getAll('fornecedores', 'select=nome')) {
      existentes.add(String(r.nome))
    }
    const faltando = nomes.filter(n => !existentes.has(n))
    if (faltando.length === 0) return
    await this.upsert(
      'fornecedores',
      faltando.map(n => buildFornRow(n, {})),
      'nome',
    )
  }

  // ── cadastros por entidade (fornecedores) ──────────────────────────────────
  async salvarFornecedor(nome: string, data: Row, nomeAntigo?: string): Promise<void> {
    if (nomeAntigo && nomeAntigo !== nome) {
      await this.renomearFornecedor(nomeAntigo, nome, data)
      return
    }
    await this.upsert('fornecedores', [buildFornRow(nome, data)], 'nome')
  }

  async removerFornecedor(nome: string): Promise<void> {
    // FK on delete cascade remove os materiais do fornecedor junto.
    await this.del('fornecedores', `nome=eq.${encodeURIComponent(nome)}`)

    // ── o cascade acontece no SERVIDOR; o cache não fica sabendo ─────────────
    //
    // O del() invalida a tabela que ele apagou, e só ela. Mas quem apaga o
    // fornecedor apaga os MATERIAIS dele junto, por FK — no Postgres, sem
    // passar por aqui. Sem esta linha o cache continuava servindo os materiais
    // de um fornecedor que não existe mais, até vencer ou a página recarregar.
    this.invalidarCache('materiais')
  }

  // ── renomear fornecedor ────────────────────────────────────────────────────
  //
  // CAMINHO BOM: um UPDATE na chave. A FK de materiais é "on update cascade",
  // então o Postgres move os materiais junto, na MESMA transação — nada é
  // copiado e não existe instante em que os dois nomes coexistem.
  //
  // CAMINHO ANTIGO (plano B): cria o novo, copia os materiais, apaga o antigo.
  // Funciona, mas são três operações soltas: rede caindo no meio deixa DOIS
  // fornecedores, o novo sem materiais e o antigo intacto.
  //
  // O plano B fica porque o UPDATE depende de duas coisas fora deste código: o
  // ramo "UPDATE" no fluxo do Power Automate e o "on update cascade" na FK.
  // Faltando qualquer uma, o UPDATE falha — e falhar sem renomear seria pior
  // que renomear pelo caminho antigo.
  //
  // forn_overrides fica de fora do cascade nos dois caminhos: é chave de JSONB,
  // sem FK. Por isso a correção dos centros é sempre um passo à parte.
  private async renomearFornecedor(antigo: string, novo: string, data: Row): Promise<void> {
    try {
      await this.update(
        'fornecedores',
        `nome=eq.${encodeURIComponent(antigo)}`,
        { nome: novo },
      )
      // Mesmo caso do removerFornecedor, pelo outro lado da FK: o "on update
      // cascade" MOVE os materiais para o nome novo, no servidor. O update()
      // invalida só 'fornecedores', e o cache de materiais ficaria com a chave
      // antiga — apontando para um fornecedor que já não se chama assim.
      this.invalidarCache('materiais')
      // Só depois de o nome ter migrado é que gravamos o resto da edição —
      // assim um erro aqui deixa o fornecedor renomeado e íntegro.
      await this.upsert('fornecedores', [buildFornRow(novo, data)], 'nome')
      await this.renomearFornEmCentros(antigo, novo)
      return
    } catch (e) {
      console.warn('renomearFornecedor: UPDATE atômico indisponível, usando copiar-e-apagar', e)
    }

    await this.upsert('fornecedores', [buildFornRow(novo, data)], 'nome')
    const mats = await this.getAll(
      'materiais',
      `select=*&fornecedor=eq.${encodeURIComponent(antigo)}`,
    )
    if (mats.length > 0) {
      const rows = mats.map(m =>
        buildMaterialRow(novo, String(m.codigo), materialRowToLegacy(m)),
      )
      await this.upsert('materiais', rows, 'fornecedor,codigo')
    }
    await this.renomearFornEmCentros(antigo, novo)
    await this.removerFornecedor(antigo)
  }

  // centros.forn_overrides é um JSONB com o NOME do fornecedor como chave. Não
  // há FK ali, então nenhum cascade alcança: sem isto, renomear deixava o
  // override preso ao nome antigo e ele parava de valer, calado.
  // O Coreon já fazia (FornCadastroService.RenomearFornEmCentros) — aqui faltava.
  private async renomearFornEmCentros(antigo: string, novo: string): Promise<void> {
    const centros = await this.getAll('centros', 'select=centro,forn_overrides')
    const rows: Row[] = []
    for (const c of centros) {
      const ov = c.forn_overrides as Record<string, unknown> | null | undefined
      if (!ov || !Object.prototype.hasOwnProperty.call(ov, antigo)) continue
      const novoOv = { ...ov }
      novoOv[novo] = novoOv[antigo]
      delete novoOv[antigo]
      rows.push({ centro: c.centro, forn_overrides: novoOv })
    }
    if (rows.length > 0) await this.upsert('centros', rows, 'centro')
  }

  // ── cadastros por entidade (usuários) ──────────────────────────────────────
  async salvarUsuario(
    username: string, data: Row, usernameAntigo?: string,
  ): Promise<{ enfileirado: boolean; mensagem: string }> {
    // Chamada direta (não via upsert) para ler o corpo da resposta: abaixo de
    // dev, cadastro NOVO volta 202 { enfileirado, mensagem } em vez de gravar.
    const txt = await this.pa({
      op: 'UPSERT',
      tabela: 'usuarios',
      linhas: [buildUsuarioRow(username, data)],
      conflito: 'username',
      usuario: this.usuario,
    })
    this.invalidarCache('usuarios')
    if (usernameAntigo && usernameAntigo !== username) await this.removerUsuario(usernameAntigo)

    try {
      const j = JSON.parse(txt) as Record<string, unknown>
      if (j && typeof j === 'object' && j.enfileirado === true) {
        return {
          enfileirado: true,
          mensagem: String(j.mensagem ?? 'Cadastro enviado para aprovação.'),
        }
      }
    } catch {
      /* corpo vazio (204) ou não-JSON = escrita normal */
    }
    return { enfileirado: false, mensagem: '' }
  }

  async removerUsuario(username: string): Promise<void> {
    await this.del('usuarios', `username=eq.${encodeURIComponent(username)}`)
  }

  // ── cadastro por material (edição direta de um item) ───────────────────────
  //
  // Diferente do itens.json em bloco (escreverArquivo, com diff): aqui é UMA
  // linha por vez, como salvarUsuario. garantirFornecedores cobre a FK
  // materiais→fornecedores; renomear o código apaga a linha antiga. Não mexe
  // no snapshot de diff — esta via não passa por lerArquivo/escreverArquivo.
  async nomesFornecedores(): Promise<string[]> {
    const rows = await this.getAll('fornecedores', 'select=nome&order=nome')
    return rows.map(r => String(r.nome ?? '')).filter(n => n !== '')
  }

  async lerMateriaisDoForn(fornecedor: string): Promise<Array<{ codigo: string; item: Row }>> {
    const rows = await this.getAll(
      'materiais',
      `select=*&fornecedor=eq.${encodeURIComponent(fornecedor)}&order=codigo`,
    )
    return rows.map(r => ({ codigo: String(r.codigo ?? ''), item: materialRowToLegacy(r) }))
  }

  async salvarMaterial(
    fornecedor: string, codigo: string, item: Row, codigoAntigo?: string,
  ): Promise<void> {
    await this.garantirFornecedores([fornecedor])
    await this.upsert('materiais', [buildMaterialRow(fornecedor, codigo, item)], 'fornecedor,codigo')
    if (codigoAntigo && codigoAntigo !== codigo) {
      await this.del(
        'materiais',
        `fornecedor=eq.${encodeURIComponent(fornecedor)}&codigo=eq.${encodeURIComponent(codigoAntigo)}`,
      )
    }
  }

  async removerMaterial(fornecedor: string, codigo: string): Promise<void> {
    await this.del(
      'materiais',
      `fornecedor=eq.${encodeURIComponent(fornecedor)}&codigo=eq.${encodeURIComponent(codigo)}`,
    )
  }

  // ── cadastros por entidade (centros) ───────────────────────────────────────
  async salvarCentro(centro: string, data: Row, centroAntigo?: string): Promise<void> {
    await this.upsert('centros', [buildCentroRow(centro, data)], 'centro')
    if (centroAntigo && centroAntigo !== centro) await this.removerCentro(centroAntigo)
  }

  async removerCentro(centro: string): Promise<void> {
    await this.del('centros', `centro=eq.${encodeURIComponent(centro)}`)
  }

  // ── termos globais (replace-all) ───────────────────────────────────────────
  async replaceTermosGlobais(termos: {
    TermosGenericos?: Array<{ Tipo?: string; Texto?: string }>
    FimTermos?: Array<{ Tipo?: string; Texto?: string }>
  }): Promise<void> {
    await this.del('termos_globais', 'id=gte.0')
    const rows: Row[] = []
    let o = 0
    for (const e of termos.TermosGenericos ?? [])
      rows.push({ tipo: e.Tipo ?? '', texto: e.Texto ?? '', is_fim: false, ordem: ++o })
    o = 0
    for (const e of termos.FimTermos ?? [])
      rows.push({ tipo: e.Tipo ?? '', texto: e.Texto ?? '', is_fim: true, ordem: ++o })
    await this.upsert('termos_globais', rows, null)
  }

  // Upsert bruto (usado pela importação única). onConflict null = insert puro.
  async upsertBruto(table: string, rows: Row[], onConflict: string | null): Promise<void> {
    await this.upsert(table, rows, onConflict)
  }

  async deleteBruto(table: string, filter: string): Promise<void> {
    await this.del(table, filter)
  }

  // ── introspecção / editor universal ───────────────────────────────────────

  // Documento OpenAPI da raiz do PostgREST (descreve tabelas/colunas/PKs).
  // Requer que o fluxo do PA trate op=OPENAPI (proxy do GET /rest/v1/).
  async openApi(): Promise<unknown> {
    const txt = await this.pa({ op: 'OPENAPI', usuario: this.usuario })
    return parseJson(txt)
  }

  // Uma página de linhas de qualquer tabela (paginação/ordem/filtros do caller).
  //
  // 'select' existe por causa das colunas GORDAS. O historico carrega 'nfs' e
  // 'detalhe' em jsonb; varrer a tabela inteira com select=* só para contar
  // ações traria megabytes que ninguém vai ler. Ausente continua sendo '*',
  // que é o que todo chamador anterior espera.
  async lerLinhas(
    table: string,
    opts: {
      order?: string
      limit?: number
      offset?: number
      filtros?: string
      select?: string
    } = {},
  ): Promise<Row[]> {
    const parts = [`select=${opts.select ?? '*'}`]
    if (opts.order) parts.push(`order=${opts.order}`)
    if (opts.limit != null) parts.push(`limit=${opts.limit}`)
    if (opts.offset != null) parts.push(`offset=${opts.offset}`)
    if (opts.filtros) parts.push(opts.filtros)
    return this.getAll(table, parts.join('&'))
  }

  async salvarLinha(table: string, payload: Row, onConflict: string | null): Promise<void> {
    await this.upsert(table, [payload], onConflict)
  }

  async deletarLinha(table: string, filtro: string): Promise<void> {
    await this.del(table, filtro)
  }

  // UPDATE (PATCH) por filtro: só toca em linha que JÁ existe. Diferente do
  // salvarLinha (upsert), que com merge-duplicates monta uma tupla de INSERT e
  // esbarra no NOT NULL de colunas não enviadas (ex.: 'acao') antes de resolver
  // o conflito — criando lixo ou falhando. Para mudar campos de uma linha
  // conhecida pelo id, é este o caminho.
  async atualizarLinha(table: string, filtro: string, valores: Row): Promise<void> {
    await this.update(table, filtro, valores)
  }

  /**
   * Chama uma função do Postgres (POST /rest/v1/rpc/<funcao>) pelo fluxo.
   *
   * Exige o ramo op:"RPC" no Power Automate — o mesmo que o Coreon usa para
   * reservar solicitação. É POST porque a função escreve: o PostgREST roda GET
   * em transação read-only e recusaria.
   *
   * ⚠ A função chamada NÃO pode ser 'returns void'. Void faz o PostgREST
   *   responder 204 sem corpo, e corpo vazio aqui é indistinguível de uma
   *   resposta perdida no caminho — por isso as funções do 0021 devolvem
   *   boolean.
   */
  async rpc(funcao: string, args: Record<string, unknown>): Promise<unknown> {
    const txt = await this.pa({
      op: 'RPC',
      funcao,
      args,
      usuario: this.usuario,
    })
    if (!txt.trim())
      throw new Error(
        `RPC '${funcao}' devolveu corpo vazio. O ramo RPC do fluxo não está ` +
          `repassando a resposta, ou a função é 'returns void'.`,
      )
    return parseJson(txt)
  }
}

// Compara as colunas de negócio de materiais (ignora updated_at etc.).
function materiaisIguais(nova: Row, atual: Row): boolean {
  return (
    canon(nova.descricao ?? null) === canon(atual.descricao ?? null) &&
    canon(nova.referencias ?? {}) === canon(atual.referencias ?? {}) &&
    canon(nova.alias_referencias ?? {}) === canon(atual.alias_referencias ?? {}) &&
    canon(nova.umb_migo ?? null) === canon(atual.umb_migo ?? null)
  )
}
