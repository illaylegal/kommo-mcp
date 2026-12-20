# Changelog

Todas as alterações relevantes deste projeto serão documentadas neste arquivo.

O formato é baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/)
e este projeto segue [Versionamento Semântico](https://semver.org/lang/pt-BR/).

## [Unreleased]

### Segurança

- `KOMMO_BASE_URL` restrito a `*.kommo.com` (`KOMMO_ALLOWED_HOST_SUFFIXES` para
  sobrescrever), evitando envio do token a hosts arbitrários.
- Logs de erro não despejam mais objetos de erro do axios (que carregam o header
  `Authorization`).

### Adicionado

- Country fields (Païs de facturació on leads; Adreça País, Nacionalitat, Pais Neixement on
  contacts) are stored as ISO 3166-1 alpha-2 codes; a value with no inferable code is refused.
  Stored names are converted on the lead's next stage move.
- Schema-aware custom field writes for leads, contacts and companies
  (docs/CUSTOM_FIELDS.md): typed coercion (Spanish number format, dates in the account
  timezone, phones/e-mails), read-only tracking fields, deployment rules
  (`KOMMO_FIELD_RULES_FILE`: allowed codes, normalization, read-only fields, real-value
  validators for tax IDs, postal codes, provinces, countries, amounts and placeholders), and
  stage moves of leads with Sale > 0 refused while stage-required fields are empty or
  rule-checked values are invalid.
- Allowed procedure codes can come live from l'Eina's process type catalogue
  (`EINA_URL`, `EINA_API_KEY`; new egress to that host only), with the static list as fallback.
  `get_custom_fields` gains `field` for one field's full detail.
- Chat conversation search (`search_conversations`, `get_conversation`) over the
  convosaver Kommo Mirror archive: client chats and internal employee messages in
  cards, with kind, card and date filters. Enabled by `CONVOSAVER_URL` and
  `CONVOSAVER_API_KEY`; see `docs/CONVERSATIONS.md`.
- Histórico de eventos, somente leitura: `get_lead_stage_changes` (mudanças de etapa com
  pipeline/etapa de origem e destino por nome, autor e data; filtros por lead, etapa,
  usuário e período), `get_events` (`/api/v4/events` com valores antes/depois legíveis) e
  `get_event_types`. Mudanças de campos em `KOMMO_HIDDEN_FIELDS` são omitidas (fail closed).
  Erro 402 do Kommo (conta não paga/plano) é informado explicitamente.
- Notas de domínio da implantação (`KOMMO_DOMAIN_NOTES_FILE`): texto com as convenções da
  empresa (pipelines/etapas → processamento, vendas, agendamentos; vocabulário) enviado a
  todo cliente MCP como `instructions` e no resource `kommo://domain-notes`.
- Campos personalizados: tool `get_custom_fields` e resource `kommo://custom-fields` com as
  definições da conta.
- Leads, contatos e empresas são devolvidos normalizados: `custom_fields` por nome e
  tipados (datas ISO no fuso da conta, números, booleanos, rótulos de opções, telefones e
  e-mails com tipo), UTM em `tracking`, nomes de pipeline/etapa/usuário, datas ISO, sem
  `_links`. `KOMMO_HIDDEN_FIELDS` remove campos sensíveis antes de chegarem ao modelo.
- OAuth 2.1 com login Google Workspace (opcional, `GOOGLE_CLIENT_ID`): o servidor
  HTTP vira recurso protegido e servidor de autorização (PRM, metadata RFC 8414,
  DCR, Client ID Metadata Documents, PKCE S256). Cada membro da equipe usa seu
  próprio token Kommo ("Agente de <Nome>") via `MCP_STAFF_FILE`, com papéis
  leitura/escrita e log de auditoria por usuário. Ver `docs/OAUTH.md`.
- Tools de domínio: `get/create/update_contact`, `get/create/update_company`,
  `get/update_task`, `search_entities` e `link_entities`.
- Modo `MCP_READ_ONLY` para bloquear tools de escrita em demos/exploração.
- Endpoint `/metrics` com contadores operacionais sem PII/segredos.
- `ask_kommo` passa a expor `query_plan` e `citations` tipadas; vendas usam um
  único fetch com filtro local (closed_at/categoria) e meses exigem palavra inteira.
- Allow-list opcional de IPs clientes (`MCP_ALLOWED_IPS`) e suporte a
  `MCP_TRUST_PROXY` para rate limit/allow-list atrás de reverse proxy.
  `MCP_TRUST_PROXY=1` passa a significar um hop (não `true`/cadeia inteira).
- `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1).
- `SECURITY.md` com política de divulgação responsável.
- `CHANGELOG.md` dedicado (extraído do README).
- Templates de issue (bug report, feature request) e template de Pull Request.
- Workflow de CI (`.github/workflows/ci.yml`) rodando build, typecheck, lint e format check.
- `.editorconfig`, configuração de ESLint e Prettier.
- Arquivo `.dockerignore`.
- Testes de integração do lifecycle, autenticação, Origin e schemas.
- Testes unitários dos handlers de leitura e escrita com cliente Kommo simulado.
- Teste de conformidade ponta a ponta com o cliente MCP TypeScript oficial.
- Validação JSON Schema dos argumentos de todas as tools pelo SDK oficial.
- `ROADMAP.md` e `MAINTAINERS.md`.
- Endpoint `/ready`, timeout configurável e retry seguro para leituras.
- Anotações MCP de risco e confirmação opcional para operações de escrita.
- Testes de contrato HTTP da API Kommo e cobertura de todas as tools anunciadas.
- Workflow de release para imagem GHCR com SBOM/provenance e publicação npm opcional.
- Transporte local `stdio` e executável `kommo-mcp-server` para instalação npm.
- Compatibilidade stateless com clientes MCP da família 2025.
- Limitador coordenado de requisições ao Kommo por processo.
- Cobertura do código de produção medida no CI com pisos explícitos para
  linhas, branches e funções, compatíveis com Node 22 e 24.
- Análise CodeQL semanal e em Pull Requests.
- Smoke tests do pacote npm e da imagem GHCR após a publicação.
- Rate limiting por endereço cliente no endpoint `/mcp`.
- Teste de CI que garante o fail-closed da imagem em host externo sem token.

### Modificado

- `create_task` passa a restringir `entity_type` ao enum `leads|contacts|companies`.
- Canal privado de segurança passou a ser o e-mail do mantenedor. O formulário público de Security Advisories permanece indisponível para relatores externos.
- `CONTRIBUTING.md` reescrito e alinhado à estrutura real do projeto.
- `LICENSE`: titular corrigido para o autor real do projeto.
- `package.json`: `author`, `repository`, `bugs`, `homepage`, `engines.node` e novos scripts (`typecheck`, `lint`, `format`).
- `Dockerfile`: deixou de copiar `.env` para dentro da imagem; healthcheck migrado para Node (não requer `curl`); ajustado `NODE_ENV`, `PORT` e `MCP_HOST` como env padrão.
- `README.md`: badges, seção de integração com clientes MCP (Cursor/Claude), troubleshooting e links para políticas da comunidade.
- Dependências de produção atualizadas e vulnerabilidades conhecidas corrigidas.
- CI passa a reprovar lint/formatação, executar testes e auditar dependências.
- Servidor exige autenticação quando exposto fora de interfaces loopback.
- Tipos da API Kommo e da análise conversacional agora são explícitos; o lint
  volta a proibir `any` em todo código-fonte.
- Instruções atuais para conectores remotos do Claude Desktop.
- Servidor migrado integralmente para o SDK MCP oficial v2 e para a revisão
  `2026-07-28`, preservando compatibilidade stateless com clientes da família 2025.
- Release passa a exigir credenciais npm e publica tags Docker exatas, minor e `latest`.
- Versão preparada para `3.0.0` devido à quebra de compatibilidade do protocolo.
- Relatórios e dashboard passaram a ser calculados com endpoints públicos
  documentados de leads, pipelines, usuários e tarefas.
- Payloads de iniciar e parar Salesbot corrigidos conforme a API v4 oficial.
- Falhas de paginação agora interrompem a operação em vez de retornar totais parciais.
- Tipos de Node alinhados ao menor runtime suportado e requisitos de desenvolvimento documentados.
- Workflow de release dividido em validação, npm, GHCR e criação da GitHub Release.
- Timeout e número de retentativas agora rejeitam configurações inválidas.
- Runtime mínimo atualizado para Node 22.13; a imagem oficial passa a usar Node 24 LTS.
- Autenticação também validada em `createApp()`; imagem Docker passa a usar
  loopback por padrão.
- Confirmação explícita passa a ser obrigatória por padrão nas tools de escrita,
  com opt-out consciente por `MCP_CONFIRM_WRITES=false`.
- Schemas e handlers de escrita passam a aceitar apenas campos declarados.

### Removido

- `GITHUB_UPDATE_INSTRUCTIONS.md` (documento interno que não deveria estar no repositório público).
- Entrada `.dockerignore` do `.gitignore` (o `.dockerignore` agora é versionado).
- Implementação MCP HTTP artesanal e sua validação AJV duplicada.
- Chamadas analíticas para endpoints Kommo sem documentação pública.

## [2.0.0]

### Adicionado

- Arquitetura modular (separação em `src/mcp/`, `src/ask-kommo.ts`).
- 11 novas tools: `get_account`, `get_lead`, `update_lead`, `move_lead`,
  `get_pipelines`, `get_dashboard`, `create_task`, `get_users`,
  `get_loss_reason`, `get_notes`, `add_note`.
- 2 novos resources: `kommo://dashboard`, `kommo://account`.
- 2 novos prompts: `analise_pipeline`, `motivos_perda`.
- API de notas: listar e criar notas.

### Modificado

- Remoção de valores hardcoded e código duplicado.
- `env.example` sanitizado (sem tokens reais).

[Unreleased]: https://github.com/Miguelgbastos/Kommo-MCP/compare/v2.0.0...HEAD
[2.0.0]: https://github.com/Miguelgbastos/Kommo-MCP/releases/tag/v2.0.0
