import {
  atom,
  Badge,
  Button,
  Card,
  Code,
  EmptyState,
  Heading,
  host,
  List,
  ListItem,
  on,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Switch,
  Text,
  Textarea,
  type PanelContext,
} from 'orca'
import type { PacingBand, PacingMode, RouteDecision, TaskRole } from './core/types.ts'
import type { BucketPacingDto, HubStateDto } from './protocol.ts'

interface LiveAgentRow {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
}

const hubState = atom<HubStateDto | null>(null)
const loading = atom(false)
const role = atom<TaskRole>('role', 'survey', { persist: 'plugin' })
const promptText = atom('draftPrompt', '', { persist: 'memory' })
const preview = atom<RouteDecision | null>(null)
const launchNotice = atom<string | null>(null)
const directAnswer = atom<string | null>(null)
const workspacePath = atom<string | undefined>(undefined)
const liveAgents = atom<LiveAgentRow[]>([])

const ROLE_OPTIONS: { value: TaskRole; label: string }[] = [
  { value: 'summarize', label: '要約・定型変換 (summarize)' },
  { value: 'ask', label: '軽い調べもの (ask)' },
  { value: 'survey', label: 'コード下調べ (survey)' },
  { value: 'edit', label: '1〜2ファイル軽編集 (edit)' },
  { value: 'design', label: '設計・大実装・難デバッグ (design)' },
  { value: 'gh', label: 'GitHub 絡み (gh)' },
]

const MODE_OPTIONS: { value: PacingMode; label: string }[] = [
  { value: 'eco', label: '省エネ (無料優先)' },
  { value: 'standard', label: '標準 (自動ペーシング)' },
  { value: 'boost', label: '全力 (定額優先)' },
]

function pacingLabel(p: BucketPacingDto | undefined): { text: string; tone: 'success' | 'neutral' | 'warning' } | null {
  if (!p || p.paceRatio === null) return null
  const r = `${p.paceRatio.toFixed(1)}x`
  const band: PacingBand = p.band
  if (band === 'surplus') return { text: `余裕 ${r}`, tone: 'success' }
  if (band === 'conserve') return { text: `節約 ${r}`, tone: 'warning' }
  return { text: `適正 ${r}`, tone: 'neutral' }
}

async function refreshPreview(): Promise<void> {
  const ws = read(workspacePath)
  const decision = await plugin.request(
    'route.preview',
    ws ? { role: read(role), workspacePath: ws } : { role: read(role) },
  )
  set(preview, decision)
}

async function refreshAgents(): Promise<void> {
  try {
    const res = await host.call('agents.list')
    set(liveAgents, res.agents as LiveAgentRow[])
  } catch {
    // ignore if no focused workspace
  }
}

async function handleRefreshQuota(): Promise<void> {
  set(loading, true)
  try {
    const next = await plugin.request('quota.refresh')
    set(hubState, next)
    await refreshPreview()
  } finally {
    set(loading, false)
  }
}

async function handleRefreshClaude(): Promise<void> {
  set(loading, true)
  try {
    const next = await plugin.request('quota.refreshClaude', undefined, { timeoutMs: 35_000 })
    set(hubState, next)
    await refreshPreview()
  } finally {
    set(loading, false)
  }
}

async function handleLaunch(): Promise<void> {
  const text = read(promptText).trim()
  if (!text) {
    set(launchNotice, 'プロンプトを入力してください')
    return
  }
  set(loading, true)
  set(launchNotice, null)
  set(directAnswer, null)
  try {
    const ws = read(workspacePath)
    const res = await plugin.request(
      'route.launch',
      ws ? { role: read(role), prompt: text, workspacePath: ws } : { role: read(role), prompt: text },
    )
    if (res.ok) {
      set(launchNotice, `起動完了: ${res.decision.selected?.label ?? ''}`)
      if (res.responseText) {
        set(directAnswer, res.responseText.slice(0, 4000))
      }
      set(promptText, '')
    } else {
      set(launchNotice, `起動失敗: ${res.detail ?? res.decision.reason}`)
    }
    await refreshPreview()
  } finally {
    set(loading, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('state.changed', (next) => {
      set(hubState, next)
      void refreshPreview()
    }),
  )
  ctx.subscriptions.push(
    on('agent.status.changed', () => {
      void refreshAgents()
    }),
  )
  ctx.subscriptions.push(
    on('workspace.changed', () => {
      void refreshAgents()
      void refreshPreview()
    }),
  )

  void plugin.request('state.get').then((s) => {
    set(hubState, s)
    return refreshPreview()
  })
  void refreshAgents()
}

function QuotaRow(props: {
  label: string
  weeklyPct?: number
  fiveHourPct?: number
  pacing?: BucketPacingDto
}) {
  const pBadge = pacingLabel(props.pacing)
  return (
    <Stack gap="xs">
      <Row justify="between" align="center" wrap>
        <Text size="sm" weight="medium">
          {props.label}
        </Text>
        <Row gap="xs">
          {pBadge ? <Badge tone={pBadge.tone}>{pBadge.text}</Badge> : null}
          {props.weeklyPct !== undefined ? (
            <Badge tone={props.weeklyPct < 20 ? 'warning' : 'neutral'}>週 {Math.round(props.weeklyPct)}%</Badge>
          ) : null}
          {props.fiveHourPct !== undefined ? (
            <Badge tone={props.fiveHourPct < 20 ? 'danger' : 'success'}>5h {Math.round(props.fiveHourPct)}%</Badge>
          ) : null}
        </Row>
      </Row>
      {props.weeklyPct !== undefined ? (
        <Progress label={`${props.label} weekly`} labelHidden value={Math.round(props.weeklyPct)} />
      ) : null}
    </Stack>
  )
}

export default function Panel() {
  const s = read(hubState)
  const busy = read(loading)
  const currentRole = read(role)
  const currentPreview = read(preview)
  const notice = read(launchNotice)
  const answer = read(directAnswer)
  const agents = read(liveAgents)

  const gem = s?.quota.buckets['agy:gemini']
  const tp = s?.quota.buckets['agy:3p']
  const cl = s?.quota.buckets['claude']
  const recentRuns = (s?.recentRuns ?? []).slice(0, 8)
  const cooldownCount = Object.values(s?.quota.cooldowns ?? {}).filter((t) => t > Date.now()).length

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Model Router</Heading>
        <Row gap="xs">
          <Button size="xs" variant="ghost" disabled={busy} onPress={handleRefreshClaude}>
            Claude枠
          </Button>
          <Button size="xs" variant="outline" icon="refresh" disabled={busy} onPress={handleRefreshQuota}>
            更新
          </Button>
        </Row>
      </Row>

      <Card title="残量 & 週間ペース">
        <Stack gap="sm">
          <QuotaRow
            label="agy Gemini"
            weeklyPct={gem?.weekly?.remainingPct}
            fiveHourPct={gem?.fiveHour?.remainingPct}
            pacing={s?.pacing['agy:gemini']}
          />
          <QuotaRow
            label="agy Claude/GPT (3p)"
            weeklyPct={tp?.weekly?.remainingPct}
            fiveHourPct={tp?.fiveHour?.remainingPct}
            pacing={s?.pacing['agy:3p']}
          />
          {cl ? (
            <QuotaRow
              label="Claude"
              weeklyPct={cl.weekly?.remainingPct}
              fiveHourPct={cl.fiveHour?.remainingPct}
              pacing={s?.pacing['claude']}
            />
          ) : (
            <Text size="xs" muted>
              Claude 枠: 右上の「Claude枠」を押すと公式 stream-json から取得します
            </Text>
          )}
          {s?.lastRefreshedAtMs ? (
            <Text size="xs" muted>
              最終更新: <RelativeTime at={s.lastRefreshedAtMs} />
            </Text>
          ) : null}
          {s?.lastError ? (
            <Text size="xs" tone="warning">
              {s.lastError}
            </Text>
          ) : null}
          {cooldownCount > 0 ? (
            <Row justify="between" align="center">
              <Badge tone="warning">クールダウン中: {cooldownCount} 件</Badge>
              <Button
                size="xs"
                variant="ghost"
                onPress={() => {
                  void plugin.request('cooldown.clear').then((n) => set(hubState, n))
                }}
              >
                解除
              </Button>
            </Row>
          ) : null}
        </Stack>
      </Card>

      <Card title="モード & 従量ガード">
        <Stack gap="sm">
          <Select
            label="ペーシングモード"
            value={s?.mode ?? 'standard'}
            options={MODE_OPTIONS}
            onChange={(val) => {
              void plugin.request('mode.set', { mode: val as PacingMode }).then((n) => {
                set(hubState, n)
                void refreshPreview()
              })
            }}
          />
          <Switch
            label="従量課金 (OpenRouter 有料) を一時許可 (次1タスク)"
            checked={Boolean(s?.metered.enabled)}
            onChange={(checked) => {
              void plugin
                .request('metered.set', checked ? { enabled: true, scope: 'next-task' } : { enabled: false, scope: 'off' })
                .then((n) => {
                  set(hubState, n)
                  void refreshPreview()
                })
            }}
          />
        </Stack>
      </Card>

      <Card title="役割ベース振り分け起動">
        <Stack gap="sm">
          <Select
            label="役割"
            value={currentRole}
            options={ROLE_OPTIONS}
            onChange={(val) => {
              set(role, val as TaskRole)
              void refreshPreview()
            }}
          />
          {currentPreview ? (
            <Row justify="between" align="center" wrap>
              <Badge tone={currentPreview.ok ? 'accent' : 'danger'}>
                {currentPreview.selected ? currentPreview.selected.label : '候補なし'}
              </Badge>
              <Text size="xs" muted>
                {currentPreview.reason}
              </Text>
            </Row>
          ) : null}
          <Textarea
            label="プロンプト"
            placeholder="この役割で委任する作業内容..."
            rows={3}
            value={read(promptText)}
            onChange={(v) => set(promptText, v)}
          />
          <Button variant="solid" tone="accent" icon="play" disabled={busy} onPress={handleLaunch}>
            最適モデルで起動
          </Button>
          {notice ? (
            <Text size="xs" tone="accent">
              {notice}
            </Text>
          ) : null}
          {answer ? <Code block>{answer}</Code> : null}
        </Stack>
      </Card>

      <Separator />

      <Card title={`直近の委任・振り分け (${recentRuns.length})`}>
        {recentRuns.length === 0 ? (
          <EmptyState
            title="履歴なし"
            description="チャットからの MCP route_task やパネル起動がここに記録されます"
            icon="activity"
          />
        ) : (
          <Stack gap="xs">
            <List label="Recent delegations">
              {recentRuns.map((r) => (
                <ListItem
                  key={r.id}
                  title={`${r.role} → ${r.modelId}`}
                  description={`${r.outcome}${r.note ? ` · ${r.note}` : ''}`}
                  icon={r.outcome === 'failed' || r.outcome === 'rate_limited' ? 'warning' : 'zap'}
                />
              ))}
            </List>
            <Row justify="end">
              <Button
                size="xs"
                variant="ghost"
                onPress={() => {
                  void plugin.request('runs.clear').then((n) => set(hubState, n))
                }}
              >
                履歴をクリア
              </Button>
            </Row>
          </Stack>
        )}
      </Card>

      <Card title={`稼働中エージェント (${agents.length})`}>
        {agents.length === 0 ? (
          <EmptyState title="稼働中なし" description="このワークスペースで実行中のエージェントはありません" icon="bot" />
        ) : (
          <List label="Active agents">
            {agents.map((a, idx) => (
              <ListItem
                key={a.terminalId ?? String(idx)}
                title={a.title ?? a.agent ?? 'agent'}
                description={`${a.agent ?? '-'} · ${a.state}`}
                icon="bot"
              />
            ))}
          </List>
        )}
      </Card>
    </Stack>
  )
}
