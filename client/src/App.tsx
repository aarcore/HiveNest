import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import {
  closeSession,
  deleteHost,
  hostHasProxyJump,
  hostNeedsPassword,
  proxyJumpNeedsPassword,
  isHostKeyError,
  isJumpPasswordRequired,
  isPasswordRequiredError,
  jumpHostNeedsPassword,
  jumpHostsNeedingPassword,
  jumpPasswordCacheKey,
  jumpChainIds,
  resolveJumpChain,
  listHosts,
  listSessions,
  LOCAL_HOST_ID,
  openLocalSession,
  openSession,
  reconnectSession,
  type ApiError,
  type Host,
  type HostKeyInfo,
  type SessionInfo,
} from './api'
import { useI18n } from './i18n'
import { AddHostModal } from './components/AddHostModal'
import { AgentPanel, type AgentDock } from './components/AgentPanel'
import {
  ConnectPasswordModal,
  type ConnectCredentials,
} from './components/ConnectPasswordModal'
import { HostKeyModal } from './components/HostKeyModal'
import { HostSidebar } from './components/HostSidebar'
import { FleetPanel } from './components/FleetPanel'
import { ConfirmModal } from './components/ConfirmModal'
import { SettingsModal } from './components/SettingsModal'
import { HelpModal } from './components/HelpModal'
import { SessionTabs } from './components/SessionTabs'
import { useToast } from './components/Toast'
import {
  forgetHostSecrets,
  loadPassword,
  peekPassword,
} from './passwordCache'
import { TerminalPane } from './components/TerminalPane'
import { IconButton, IconChevronLeft, IconChevronRight } from './components/icons'
import { UpdateControl } from './components/UpdateControl'
import { checkSessionLink } from './sessionLink'
import { startWindowDrag, toggleFillScreen } from './windowChrome'

/** Bottom dock: the Agent may grow to this share of the window height. */
const AGENT_BOTTOM_MAX_RATIO = 0.8
const AGENT_BOTTOM_MIN = 160
/** Right dock: the Agent may widen to this share of the app width. */
const AGENT_COL_MAX_RATIO = 0.5
const AGENT_COL_MIN = 260
const AGENT_COL_DEFAULT = 340
/** Ignore a fresh session for a few seconds so wake/tab probes don't flap it. */
const REVIVE_AFTER_CONNECT_MS = 3_000
/** After an automatic reconnect, wait before trying that host again. */
const REVIVE_AFTER_LOSS_MS = 12_000
/** PTY reattach cooldown so a dead socket cannot tight-loop. */
const REVIVE_PTY_MS = 8_000
const LINK_CHECK_TIMEOUT_MS = 8_000

type PasswordPromptOpts = {
  forceJump?: boolean
  forceTarget?: boolean
  jumpOptional?: boolean
  error?: string
  /** When set, a password retry redials this session instead of opening a new tab. */
  reuseSessionId?: string
}

type ConnectActivateOpts = { activate?: boolean; reuseSessionId?: string }

type PendingConnect = {
  hostId: string
  password?: string
  jumpPassword?: string
  jumpPasswords?: Record<string, string>
  activate?: boolean
  reuseSessionId?: string
}

type InteractivePrompt =
  | {
      kind: 'password'
      host: Host
      jumpHost: Host | null
      jumpHostsNeed: Host[]
      needTarget: boolean
      needJump: boolean
      jumpOptional: boolean
      error: string
      activate: boolean
      reuseSessionId?: string
    }
  | {
      kind: 'hostkey'
      hostId: string
      creds: ConnectCredentials
      info: HostKeyInfo
      activate: boolean
      reuseSessionId?: string
    }

export function App() {
  const { t } = useI18n()
  const toast = useToast()
  const [hosts, setHosts] = useState<Host[]>([])
  const [activeHostId, setActiveHostId] = useState<string | null>(null)
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [connectingHostIds, setConnectingHostIds] = useState<ReadonlySet<string>>(() => new Set())
  const [linkEpochs, setLinkEpochs] = useState<Record<string, number>>({})
  const [modal, setModal] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [fleetOpen, setFleetOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<Host | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [editingHost, setEditingHost] = useState<Host | null>(null)
  const [pwHost, setPwHost] = useState<Host | null>(null)
  const [pwJumpHost, setPwJumpHost] = useState<Host | null>(null)
  const [pwJumpHostsNeed, setPwJumpHostsNeed] = useState<Host[]>([])
  const [pwNeedTarget, setPwNeedTarget] = useState(true)
  const [pwNeedJump, setPwNeedJump] = useState(false)
  const [pwJumpOptional, setPwJumpOptional] = useState(false)
  const [pwError, setPwError] = useState('')
  const [hostKey, setHostKey] = useState<HostKeyInfo | null>(null)
  const [pendingConnect, setPendingConnect] = useState<PendingConnect | null>(null)
  const [leftCollapsed, setLeftCollapsed] = useState(() => {
    try {
      return localStorage.getItem('hivenest_sidebar_left_collapsed') === '1'
    } catch {
      return false
    }
  })
  const [rightCollapsed, setRightCollapsed] = useState(() => {
    try {
      const v = localStorage.getItem('hivenest_sidebar_right_collapsed')
      // Default collapsed when preference unset
      return v === null ? true : v === '1'
    } catch {
      return true
    }
  })
  const [agentDock, setAgentDock] = useState<AgentDock>(() => {
    try {
      const v = localStorage.getItem('hivenest_agent_dock')
      return v === 'bottom' ? 'bottom' : 'right'
    } catch {
      return 'right'
    }
  })
  const [agentBottomH, setAgentBottomH] = useState(() => {
    try {
      const n = Number(localStorage.getItem('hivenest_agent_bottom_h'))
      if (Number.isFinite(n) && n >= 160) return Math.round(n)
    } catch {
      /* ignore */
    }
    return 240
  })
  const [agentColW, setAgentColW] = useState(() => {
    try {
      const n = Number(localStorage.getItem('hivenest_agent_col_w'))
      if (Number.isFinite(n) && n >= AGENT_COL_MIN) return Math.round(n)
    } catch {
      /* ignore */
    }
    return AGENT_COL_DEFAULT
  })
  const workspaceRef = useRef<HTMLDivElement>(null)
  const agentBottomHRef = useRef(agentBottomH)
  agentBottomHRef.current = agentBottomH
  const agentColWRef = useRef(agentColW)
  agentColWRef.current = agentColW
  const agentResizeDrag = useRef<{ startY: number; startH: number } | null>(null)
  const agentColDrag = useRef<{ startX: number; startW: number } | null>(null)
  const [agentResizing, setAgentResizing] = useState(false)
  const [agentColResizing, setAgentColResizing] = useState(false)

  const sessionHostIds = useMemo(
    () => sessions.filter((s) => !s.is_local).map((s) => s.host_id),
    [sessions],
  )

  const toggleLeft = useCallback(() => {
    setLeftCollapsed((v) => {
      const next = !v
      try {
        localStorage.setItem('hivenest_sidebar_left_collapsed', next ? '1' : '0')
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  const toggleRight = useCallback(() => {
    setRightCollapsed((v) => {
      const next = !v
      try {
        localStorage.setItem('hivenest_sidebar_right_collapsed', next ? '1' : '0')
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  const toggleAgentDock = useCallback(() => {
    setAgentDock((v) => {
      const next: AgentDock = v === 'right' ? 'bottom' : 'right'
      try {
        localStorage.setItem('hivenest_agent_dock', next)
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  const clampAgentBottomH = useCallback((h: number) => {
    const workspaceH = workspaceRef.current?.clientHeight || window.innerHeight
    // The Agent may take up to 80% of the window height; keep a readable strip
    // of terminal above it and a sane floor so the panel stays usable.
    const max = Math.max(AGENT_BOTTOM_MIN, Math.floor(workspaceH * AGENT_BOTTOM_MAX_RATIO))
    return Math.min(max, Math.max(AGENT_BOTTOM_MIN, Math.round(h)))
  }, [])

  const clampAgentColW = useCallback((w: number) => {
    const workspaceW = workspaceRef.current?.clientWidth || window.innerWidth
    // Docked right, the Agent may widen to 50% of the app width. On a narrow
    // window that cap can fall below the minimum, so never exceed the space the
    // sidebar and a terminal column need.
    const half = Math.floor(workspaceW * AGENT_COL_MAX_RATIO)
    const max = Math.max(AGENT_COL_MIN, half)
    return Math.min(max, Math.max(AGENT_COL_MIN, Math.round(w)))
  }, [])

  const persistAgentBottomH = useCallback((h: number) => {
    try {
      localStorage.setItem('hivenest_agent_bottom_h', String(h))
    } catch {
      /* ignore */
    }
  }, [])

  const persistAgentColW = useCallback((w: number) => {
    try {
      localStorage.setItem('hivenest_agent_col_w', String(w))
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => {
    if (rightCollapsed) return
    const onResize = () => {
      if (agentDock === 'bottom') {
        setAgentBottomH((h) => {
          const next = clampAgentBottomH(h)
          if (next !== h) persistAgentBottomH(next)
          return next
        })
      } else {
        setAgentColW((w) => {
          const next = clampAgentColW(w)
          if (next !== w) persistAgentColW(next)
          return next
        })
      }
    }
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [
    agentDock,
    rightCollapsed,
    clampAgentBottomH,
    clampAgentColW,
    persistAgentBottomH,
    persistAgentColW,
  ])

  const onAgentResizePointerDown = useCallback((e: ReactPointerEvent<HTMLButtonElement>) => {
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    agentResizeDrag.current = { startY: e.clientY, startH: agentBottomHRef.current }
    setAgentResizing(true)
  }, [])

  const onAgentResizePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>) => {
      const drag = agentResizeDrag.current
      if (!drag) return
      const next = clampAgentBottomH(drag.startH - (e.clientY - drag.startY))
      setAgentBottomH(next)
    },
    [clampAgentBottomH],
  )

  const onAgentResizePointerUp = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>) => {
      if (!agentResizeDrag.current) return
      agentResizeDrag.current = null
      setAgentResizing(false)
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        /* ignore */
      }
      persistAgentBottomH(agentBottomHRef.current)
    },
    [persistAgentBottomH],
  )

  /* Right-docked Agent: drag its left edge to widen. Moving the pointer left grows it. */
  const onAgentColResizePointerDown = useCallback((e: ReactPointerEvent<HTMLButtonElement>) => {
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    agentColDrag.current = { startX: e.clientX, startW: agentColWRef.current }
    setAgentColResizing(true)
  }, [])

  const onAgentColResizePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>) => {
      const drag = agentColDrag.current
      if (!drag) return
      setAgentColW(clampAgentColW(drag.startW + (drag.startX - e.clientX)))
    },
    [clampAgentColW],
  )

  const onAgentColResizePointerUp = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>) => {
      if (!agentColDrag.current) return
      agentColDrag.current = null
      setAgentColResizing(false)
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        /* ignore */
      }
      persistAgentColW(agentColWRef.current)
    },
    [persistAgentColW],
  )

  /**
   * Top strip (Grok Bot / macOS convention):
   * - drag (move) → startDragging
   * - double-click → toggleMaximize / zoom to fill
   * - single click does nothing
   */
  const topStripPtr = useRef<{ x: number; y: number; dragging: boolean } | null>(null)
  const topStripLastTap = useRef(0)
  const onTopStripPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    // Leave native traffic lights alone; match --traffic-light-safe-left.
    if (e.clientX < 112) return
    topStripPtr.current = { x: e.clientX, y: e.clientY, dragging: false }
    const onMove = (ev: PointerEvent) => {
      const s = topStripPtr.current
      if (!s || s.dragging) return
      if (Math.abs(ev.clientX - s.x) > 4 || Math.abs(ev.clientY - s.y) > 4) {
        s.dragging = true
        void startWindowDrag()
      }
    }
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      const s = topStripPtr.current
      topStripPtr.current = null
      if (!s || s.dragging) return
      if (Math.abs(ev.clientX - s.x) > 4 || Math.abs(ev.clientY - s.y) > 4) return
      const now = Date.now()
      if (now - topStripLastTap.current < 350) {
        topStripLastTap.current = 0
        void toggleFillScreen()
      } else {
        topStripLastTap.current = now
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }, [])

  const refreshHosts = useCallback(async () => {
    try {
      const d = await listHosts()
      setHosts(d.hosts || [])
    } catch (ex: any) {
      toast.error(ex.message || String(ex))
    }
  }, [toast])

  const sessionsRef = useRef(sessions)
  sessionsRef.current = sessions
  const hostsRef = useRef(hosts)
  hostsRef.current = hosts
  const activeSessionIdRef = useRef(activeSessionId)
  activeSessionIdRef.current = activeSessionId
  const linkCheckBusyRef = useRef(false)
  const revivePendingReasonRef = useRef<'wake' | 'focus' | 'tab' | 'transport' | null>(null)
  /** Skip exec probes (tab switch / focus / wake) right after a connect attempt. */
  const probeCooldownUntilRef = useRef<Map<string, number>>(new Map())
  /** Skip socket-driven revive so a dead PTY cannot tight-loop. */
  const transportCooldownUntilRef = useRef<Map<string, number>>(new Map())
  const brokenSessionIdsRef = useRef<Set<string>>(new Set())
  const closingSessionIdsRef = useRef<Set<string>>(new Set())
  const appWasHiddenRef = useRef(false)
  const promptReconnectRef = useRef<
    (
      session: SessionInfo,
      status: 'missing' | 'dead',
      opts?: { activate?: boolean },
    ) => Promise<void>
  >(async () => {})
  const connectingHostIdsRef = useRef<ReadonlySet<string>>(connectingHostIds)
  const desiredActiveHostRef = useRef<string | null>(null)
  const interactiveRef = useRef<InteractivePrompt | null>(null)
  const interactiveQueueRef = useRef<InteractivePrompt[]>([])

  function commitSessions(updater: (prev: SessionInfo[]) => SessionInfo[]) {
    setSessions((prev) => {
      const next = updater(prev)
      sessionsRef.current = next
      return next
    })
  }

  function markConnecting(hostId: string, on: boolean) {
    const cur = connectingHostIdsRef.current
    if (cur.has(hostId) === on) return
    const next = new Set(cur)
    if (on) next.add(hostId)
    else next.delete(hostId)
    connectingHostIdsRef.current = next
    setConnectingHostIds(next)
  }

  function holdUntil(map: Map<string, number>, hostId: string, ms: number) {
    const until = Date.now() + ms
    const prev = map.get(hostId) ?? 0
    if (until > prev) map.set(hostId, until)
  }

  function heldUntil(map: Map<string, number>, hostId: string) {
    return Date.now() < (map.get(hostId) ?? 0)
  }

  function bumpPty(sessionId: string) {
    setLinkEpochs((prev) => ({ ...prev, [sessionId]: (prev[sessionId] ?? 0) + 1 }))
  }

  function promptHostId(p: InteractivePrompt): string {
    return p.kind === 'password' ? p.host.id : p.hostId
  }

  function isPromptingHost(hostId: string) {
    const cur = interactiveRef.current
    if (cur && promptHostId(cur) === hostId) return true
    return interactiveQueueRef.current.some((q) => promptHostId(q) === hostId)
  }

  const ensureLocalSession = useCallback(async () => {
    if (sessionsRef.current.some((s) => s.is_local)) {
      setActiveSessionId((cur) => {
        if (cur) return cur
        const loc = sessionsRef.current.find((s) => s.is_local)
        return loc?.id ?? null
      })
      return
    }
    try {
      let s: SessionInfo | null = null
      try {
        const listed = await listSessions()
        const existing = (listed.sessions || []).find((x) => x.is_local || x.host_id === LOCAL_HOST_ID)
        if (existing) s = existing
      } catch {
        /* list optional — fall through to open */
      }
      if (!s) s = await openLocalSession()
      const normalized = { ...s, is_local: true as const, host_name: s.host_name || 'Local' }
      commitSessions((prev) => {
        if (prev.some((x) => x.is_local || x.id === normalized.id)) return prev
        return [normalized, ...prev.filter((x) => !x.is_local)]
      })
      setActiveSessionId((cur) => {
        // Prefer keeping an active remote; otherwise focus local.
        if (cur && sessionsRef.current.some((x) => x.id === cur && !x.is_local)) return cur
        if (cur && sessionsRef.current.some((x) => x.id === cur)) return cur
        return normalized.id
      })
    } catch (ex: any) {
      toast.error(ex.message || String(ex))
    }
  }, [toast])

  useEffect(() => {
    void refreshHosts()
    void ensureLocalSession()
  }, [refreshHosts, ensureLocalSession])

  function clearInteractiveState() {
    interactiveRef.current = null
    setPwHost(null)
    setPwJumpHost(null)
    setPwJumpHostsNeed([])
    setPwError('')
    setPwNeedTarget(true)
    setPwNeedJump(false)
    setPwJumpOptional(false)
    setHostKey(null)
    setPendingConnect(null)
  }

  function showInteractive(p: InteractivePrompt) {
    interactiveRef.current = p
    markConnecting(promptHostId(p), false)
    if (p.kind === 'password') {
      setHostKey(null)
      setPendingConnect(null)
      setPwError(p.error)
      setPwHost(p.host)
      setPwJumpHost(p.jumpHost)
      setPwJumpHostsNeed(p.jumpHostsNeed)
      setPwNeedTarget(p.needTarget)
      setPwNeedJump(p.needJump)
      setPwJumpOptional(p.jumpOptional)
      return
    }
    setPwHost(null)
    setPwJumpHost(null)
    setPwJumpHostsNeed([])
    setPwError('')
    setPwNeedTarget(true)
    setPwNeedJump(false)
    setPwJumpOptional(false)
    const pending: PendingConnect = {
      hostId: p.hostId,
      password: p.creds.password,
      jumpPassword: p.creds.jumpPassword,
      jumpPasswords: p.creds.jumpPasswords,
      activate: p.activate,
      reuseSessionId: p.reuseSessionId,
    }
    setPendingConnect(pending)
    setHostKey(p.info)
  }

  function dismissInteractive(onlyHostId?: string) {
    const cur = interactiveRef.current
    if (onlyHostId) {
      interactiveQueueRef.current = interactiveQueueRef.current.filter((q) => promptHostId(q) !== onlyHostId)
      if (cur && promptHostId(cur) !== onlyHostId) {
        markConnecting(onlyHostId, false)
        return
      }
    }
    const next = interactiveQueueRef.current.shift()
    if (next) {
      showInteractive(next)
      return
    }
    clearInteractiveState()
  }

  function enqueueInteractive(p: InteractivePrompt) {
    const id = promptHostId(p)
    interactiveQueueRef.current = interactiveQueueRef.current.filter((q) => promptHostId(q) !== id)
    const cur = interactiveRef.current
    if (cur && promptHostId(cur) === id) {
      showInteractive(p)
      return
    }
    if (cur) {
      interactiveQueueRef.current.push(p)
      // Keep the row spinning until this host's own dialog is shown.
      markConnecting(id, true)
      return
    }
    showInteractive(p)
  }

  function openPasswordPrompt(h: Host, opts?: PasswordPromptOpts, activate = true) {
    const list = hostsRef.current
    const needList = jumpHostsNeedingPassword(h, list)
    const jumpProfile = needList[0] || null
    const chain = resolveJumpChain(h, list)
    const jumpHost = jumpProfile || chain[0] || null
    const hasProxy = hostHasProxyJump(h)
    const proxyPw = proxyJumpNeedsPassword(h)
    const needTarget = opts?.forceTarget || hostNeedsPassword(h)
    const needJump =
      opts?.forceJump || needList.length > 0 || jumpChainIds(h).length > 0 || hasProxy || proxyPw
    const jumpOptional =
      opts?.jumpOptional !== undefined
        ? opts.jumpOptional
        : hasProxy && needList.length === 0 && !proxyPw && !opts?.forceJump && jumpChainIds(h).length === 0
    enqueueInteractive({
      kind: 'password',
      host: h,
      jumpHost,
      jumpHostsNeed: needList,
      needTarget,
      needJump,
      jumpOptional: !!jumpOptional,
      error: opts?.error || '',
      activate,
      reuseSessionId: opts?.reuseSessionId,
    })
  }

  function addOrReplaceSession(s: SessionInfo, focus: boolean) {
    commitSessions((prev) => {
      for (const x of prev) {
        if (x.host_id === s.host_id) brokenSessionIdsRef.current.delete(x.id)
      }
      return [...prev.filter((x) => x.host_id !== s.host_id), s]
    })
    if (!focus) return
    setActiveSessionId(s.id)
    if (!s.is_local) setActiveHostId(s.host_id)
  }

  async function connectWithPassword(
    hostId: string,
    creds: ConnectCredentials = {},
    hostKeyOpts?: {
      accept_host_key?: boolean
      replace_host_key?: boolean
      trust_host_key?: { host: string; port: number; public_key: string }
    },
    meta?: ConnectActivateOpts,
  ) {
    const activate = meta?.activate !== false
    if (activate) {
      desiredActiveHostRef.current = hostId
      setActiveHostId(hostId)
    }
    markConnecting(hostId, true)
    holdUntil(probeCooldownUntilRef.current, hostId, REVIVE_AFTER_CONNECT_MS)
    if (interactiveRef.current?.kind === 'password' && interactiveRef.current.host.id === hostId) {
      setPwError('')
    }
    const dialOpts = {
      password: creds.password,
      jump_password: creds.jumpPassword,
      jump_passwords: creds.jumpPasswords,
      accept_host_key: hostKeyOpts?.accept_host_key,
      replace_host_key: hostKeyOpts?.replace_host_key,
      trust_host_key: hostKeyOpts?.trust_host_key,
    }
    const reuseId = meta?.reuseSessionId
    try {
      if (reuseId) {
        // Keep this tab. Redial the session it already has.
        let s: SessionInfo
        let replaced = false
        try {
          s = await reconnectSession(reuseId, dialOpts)
        } catch (ex) {
          const err = ex as ApiError
          if (err.status !== 404) throw ex
          s = await openSession(hostId, dialOpts)
          replaced = true
        }
        const focus = activate && desiredActiveHostRef.current === hostId
        if (replaced) {
          commitSessions((prev) => {
            const idx = prev.findIndex((x) => x.id === reuseId)
            if (idx < 0) return [...prev.filter((x) => x.host_id !== s.host_id || x.is_local), s]
            const next = prev.slice()
            next[idx] = s
            return next
          })
          brokenSessionIdsRef.current.delete(reuseId)
          if (focus || activeSessionIdRef.current === reuseId) setActiveSessionId(s.id)
        } else {
          commitSessions((prev) => prev.map((x) => (x.id === s.id ? { ...x, ...s } : x)))
          brokenSessionIdsRef.current.delete(s.id)
          bumpPty(s.id)
          if (focus) setActiveSessionId(s.id)
        }
        holdUntil(probeCooldownUntilRef.current, hostId, REVIVE_AFTER_CONNECT_MS)
        dismissInteractive(hostId)
        return
      }
      // A new connection replaces only that host's prior session (keep others + local).
      const existing = sessionsRef.current.find((x) => x.host_id === hostId && !x.is_local)
      if (existing) {
        closingSessionIdsRef.current.add(existing.id)
        brokenSessionIdsRef.current.delete(existing.id)
        try {
          await closeSession(existing.id)
        } catch {
          /* ignore */
        }
        commitSessions((prev) => prev.filter((x) => x.id !== existing.id))
        closingSessionIdsRef.current.delete(existing.id)
      }
      const s = await openSession(hostId, dialOpts)
      const focus = activate && desiredActiveHostRef.current === hostId
      addOrReplaceSession(s, focus)
      holdUntil(probeCooldownUntilRef.current, hostId, REVIVE_AFTER_CONNECT_MS)
      dismissInteractive(hostId)
    } catch (ex: any) {
      const err = ex as ApiError
      if (isHostKeyError(err) && err.body?.host_key) {
        enqueueInteractive({
          kind: 'hostkey',
          hostId,
          creds,
          info: err.body.host_key,
          activate,
          reuseSessionId: meta?.reuseSessionId,
        })
        return
      }
      const msg = err.message || String(ex)
      const h = hostsRef.current.find((x) => x.id === hostId)
      const suppliedPassword = creds.password !== undefined
        || creds.jumpPassword !== undefined
        || !!(creds.jumpPasswords && Object.keys(creds.jumpPasswords).length)
      if (isJumpPasswordRequired(err) && h) {
        openPasswordPrompt(h, {
          forceJump: true,
          jumpOptional: false,
          forceTarget: hostNeedsPassword(h) || !!creds.password,
          error: msg,
          reuseSessionId: meta?.reuseSessionId,
        }, activate)
      } else if (isPasswordRequiredError(err) && h) {
        openPasswordPrompt(h, {
          forceTarget: true,
          forceJump: !!jumpHostNeedsPassword(h, hostsRef.current) || !!creds.jumpPassword,
          error: msg,
          reuseSessionId: meta?.reuseSessionId,
        }, activate)
      } else if (suppliedPassword && h) {
        openPasswordPrompt(h, {
          error: msg,
          forceTarget: hostNeedsPassword(h) || creds.password !== undefined,
          forceJump: !!creds.jumpPassword || !!(creds.jumpPasswords && Object.keys(creds.jumpPasswords).length),
          reuseSessionId: meta?.reuseSessionId,
        }, activate)
      } else {
        toast.error(msg)
      }
    } finally {
      const queued = interactiveQueueRef.current.some((q) => promptHostId(q) === hostId)
      const showing = !!interactiveRef.current && promptHostId(interactiveRef.current) === hostId
      markConnecting(hostId, queued && !showing)
    }
  }

  function onConnect(hostId: string, opts?: { force?: boolean; error?: string; activate?: boolean; reuseSessionId?: string }) {
    const h = hostsRef.current.find((x) => x.id === hostId)
    if (!h) return
    if (connectingHostIdsRef.current.has(hostId)) return
    const activate = opts?.activate !== false
    const live = sessionsRef.current.find((s) => s.host_id === hostId && !s.is_local)
    if (live && !opts?.force) {
      desiredActiveHostRef.current = hostId
      setActiveHostId(hostId)
      setActiveSessionId(live.id)
      return
    }
    if (isPromptingHost(hostId)) return
    if (activate) {
      desiredActiveHostRef.current = hostId
      setActiveHostId(hostId)
    }
    const needTarget = hostNeedsPassword(h)
    const needJumpProfiles = jumpHostsNeedingPassword(h, hostsRef.current)
    const hasChain = jumpChainIds(h).length > 0
    const hasProxy = hostHasProxyJump(h)
    const proxyPw = proxyJumpNeedsPassword(h)
    if (needTarget || needJumpProfiles.length > 0 || hasChain || hasProxy || proxyPw) {
      if (needTarget || needJumpProfiles.length > 0 || hasProxy || proxyPw) {
        markConnecting(hostId, true)
        void (async () => {
          try {
            const creds: ConnectCredentials = {}
            let haveAll = true
            if (needTarget) {
              const p = (await loadPassword(h.id)) || peekPassword(h.id)
              if (p) creds.password = p
              else haveAll = false
            }
            if (needJumpProfiles.length > 0) {
              const map: Record<string, string> = {}
              for (const j of needJumpProfiles) {
                const key = jumpPasswordCacheKey(h, j)
                const jp = (await loadPassword(key)) || peekPassword(key)
                if (jp) map[j.id] = jp
                else haveAll = false
              }
              if (Object.keys(map).length) {
                creds.jumpPasswords = map
                const first = needJumpProfiles[0]
                if (first && map[first.id]) creds.jumpPassword = map[first.id]
              }
            } else if (proxyPw) {
              const key = jumpPasswordCacheKey(h, null)
              const jp = (await loadPassword(key)) || peekPassword(key)
              if (jp) {
                creds.jumpPassword = jp
                creds.jumpPasswords = { 'proxy:0': jp }
              } else haveAll = false
            }
            if (haveAll && (creds.password || creds.jumpPassword || creds.jumpPasswords)) {
              await connectWithPassword(hostId, creds, undefined, { activate, reuseSessionId: opts?.reuseSessionId })
              return
            }
            markConnecting(hostId, false)
            openPasswordPrompt(h, {
              ...(proxyPw ? { jumpOptional: false } : {}),
              ...(opts?.error ? { error: opts.error } : {}),
              reuseSessionId: opts?.reuseSessionId,
            }, activate)
          } catch (ex: unknown) {
            markConnecting(hostId, false)
            const msg = ex instanceof Error ? ex.message : String(ex)
            toast.error(msg)
          }
        })()
        return
      }
    }
    void connectWithPassword(hostId, {}, undefined, { activate, reuseSessionId: opts?.reuseSessionId })
  }

  const dropSessionFromUi = useCallback((sessionId: string) => {
    brokenSessionIdsRef.current.delete(sessionId)
    commitSessions((prev) => prev.filter((x) => x.id !== sessionId))
    setActiveSessionId((cur) => {
      if (cur !== sessionId) return cur
      const rest = sessionsRef.current.filter((x) => x.id !== sessionId)
      const nextRemote = rest.find((s) => !s.is_local)
      const nextLocal = rest.find((s) => s.is_local)
      return nextRemote?.id ?? nextLocal?.id ?? null
    })
  }, [])

  async function promptReconnectForSession(
    session: SessionInfo,
    status: 'missing' | 'dead',
    opts?: { activate?: boolean },
  ) {
    if (session.is_local) return
    const activate = !!opts?.activate
    const msg = status === 'missing' ? t('sessionLinkMissing') : t('sessionLinkDead')
    holdUntil(probeCooldownUntilRef.current, session.host_id, REVIVE_AFTER_LOSS_MS)
    holdUntil(transportCooldownUntilRef.current, session.host_id, REVIVE_AFTER_LOSS_MS)
    brokenSessionIdsRef.current.delete(session.id)
    onConnect(session.host_id, { force: true, error: msg, activate, reuseSessionId: session.id })
  }
  promptReconnectRef.current = promptReconnectForSession

  const reviveOpenSessions = useCallback(async (reason: 'wake' | 'focus' | 'tab' | 'transport') => {
    if (linkCheckBusyRef.current) {
      const rank = { transport: 1, focus: 2, tab: 2, wake: 3 } as const
      const cur = revivePendingReasonRef.current
      revivePendingReasonRef.current = !cur || rank[reason] >= rank[cur] ? reason : cur
      return
    }
    linkCheckBusyRef.current = true
    try {
      const all = sessionsRef.current.slice()
      let targets = all
      if (reason === 'transport') {
        targets = all.filter((s) => brokenSessionIdsRef.current.has(s.id))
      } else if (reason === 'tab' || reason === 'focus') {
        const active = all.find((s) => s.id === activeSessionIdRef.current)
        targets = active ? [active] : []
      }
      const actionable = targets.filter((s) => {
        if (closingSessionIdsRef.current.has(s.id)) return false
        if (connectingHostIdsRef.current.has(s.host_id)) return false
        if (reason === 'transport') {
          if (heldUntil(transportCooldownUntilRef.current, s.host_id)) return false
        } else if (heldUntil(probeCooldownUntilRef.current, s.host_id)) return false
        if (!s.is_local && isPromptingHost(s.host_id)) return false
        const broken = brokenSessionIdsRef.current.has(s.id)
        if ((reason === 'tab' || reason === 'focus') && s.is_local && !broken) return false
        return true
      })
      if (actionable.length === 0) return

      const results = await Promise.all(actionable.map(async (session) => {
        const broken = brokenSessionIdsRef.current.has(session.id)
        let timer: ReturnType<typeof setTimeout> | undefined
        let status: 'ok' | 'missing' | 'dead' = 'dead'
        try {
          status = await Promise.race([
            checkSessionLink(session.id),
            new Promise<'dead'>((resolve) => {
              timer = setTimeout(() => resolve('dead'), LINK_CHECK_TIMEOUT_MS)
            }),
          ])
        } catch {
          status = 'dead'
        } finally {
          if (timer) clearTimeout(timer)
        }
        return { session, broken, status }
      }))

      await Promise.all(results.map(async ({ session, broken, status }) => {
        if (!sessionsRef.current.some((s) => s.id === session.id)) return
        if (closingSessionIdsRef.current.has(session.id)) return
        if (connectingHostIdsRef.current.has(session.host_id)) return
        if (status === 'ok') {
          if (!broken) return
          brokenSessionIdsRef.current.delete(session.id)
          holdUntil(transportCooldownUntilRef.current, session.host_id, REVIVE_PTY_MS)
          bumpPty(session.id)
          return
        }
        brokenSessionIdsRef.current.delete(session.id)
        holdUntil(probeCooldownUntilRef.current, session.host_id, REVIVE_AFTER_LOSS_MS)
        holdUntil(transportCooldownUntilRef.current, session.host_id, REVIVE_AFTER_LOSS_MS)
        const wasActive = activeSessionIdRef.current === session.id
        if (session.is_local) {
          if (status === 'missing') {
            try {
              const s = await openLocalSession()
              const normalized = { ...s, is_local: true as const, host_name: s.host_name || 'Local' }
              commitSessions((prev) => {
                const idx = prev.findIndex((x) => x.id === session.id)
                if (idx < 0) return [normalized, ...prev.filter((x) => !x.is_local)]
                const next = prev.slice()
                next[idx] = normalized
                return next
              })
              if (wasActive) setActiveSessionId(normalized.id)
            } catch (ex: unknown) {
              const msg = ex instanceof Error ? ex.message : String(ex)
              toast.error(msg)
            }
            return
          }
          bumpPty(session.id)
          return
        }
        await promptReconnectRef.current(session, status === 'missing' ? 'missing' : 'dead', {
          activate: wasActive,
        })
      }))
    } finally {
      linkCheckBusyRef.current = false
      const pending = revivePendingReasonRef.current
      revivePendingReasonRef.current = null
      if (pending) void reviveOpenSessions(pending)
    }
  }, [toast])

  const onTransportLost = useCallback((sessionId: string) => {
    if (closingSessionIdsRef.current.has(sessionId)) return
    const session = sessionsRef.current.find((s) => s.id === sessionId)
    if (!session) return
    brokenSessionIdsRef.current.add(sessionId)
    if (document.visibilityState !== 'visible') return
    void reviveOpenSessions('transport')
  }, [reviveOpenSessions])

  useEffect(() => {
    void reviveOpenSessions('tab')
  }, [activeSessionId, reviveOpenSessions])

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'hidden') {
        appWasHiddenRef.current = true
        return
      }
      const woke = appWasHiddenRef.current
      appWasHiddenRef.current = false
      if (woke) {
        probeCooldownUntilRef.current.clear()
        transportCooldownUntilRef.current.clear()
      }
      void reviveOpenSessions(woke ? 'wake' : 'focus')
    }
    document.addEventListener('visibilitychange', onVisible)
    let unlisten: (() => void) | undefined
    void (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        const win = getCurrentWindow()
        unlisten = await win.onFocusChanged(({ payload: focused }) => {
          if (!focused) {
            appWasHiddenRef.current = true
            return
          }
          const woke = appWasHiddenRef.current
          appWasHiddenRef.current = false
          if (woke) {
            probeCooldownUntilRef.current.clear()
            transportCooldownUntilRef.current.clear()
          }
          void reviveOpenSessions(woke ? 'wake' : 'focus')
        })
      } catch {
        /* browser dev — visibilitychange only */
      }
    })()
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      unlisten?.()
    }
  }, [reviveOpenSessions])

  async function closeSessionById(sessionId: string) {
    const target = sessionsRef.current.find((s) => s.id === sessionId)
    if (!target) return
    if (target.is_local) {
      desiredActiveHostRef.current = null
      setActiveSessionId(target.id)
      return
    }
    closingSessionIdsRef.current.add(sessionId)
    brokenSessionIdsRef.current.delete(sessionId)
    try {
      await closeSession(sessionId)
    } catch (ex: any) {
      toast.error(ex.message || String(ex))
    }
    let remaining: SessionInfo[] = []
    commitSessions((prev) => {
      remaining = prev.filter((s) => s.id !== sessionId)
      return remaining
    })
    closingSessionIdsRef.current.delete(sessionId)
    setActiveSessionId((cur) => {
      if (cur !== sessionId) return cur
      const nextRemote = remaining.find((s) => !s.is_local)
      const nextLocal = remaining.find((s) => s.is_local)
      return nextRemote?.id ?? nextLocal?.id ?? null
    })
    setActiveHostId((cur) => (cur === target.host_id ? null : cur))
    if (desiredActiveHostRef.current === target.host_id) desiredActiveHostRef.current = null
    void ensureLocalSession()
  }

  async function onDisconnectHost(hostId: string) {
    const s = sessions.find((x) => x.host_id === hostId && !x.is_local)
    if (!s) return
    await closeSessionById(s.id)
  }

  async function onDelete(id: string) {
    const h = hosts.find((x) => x.id === id)
    setDeleteTarget(h ?? null)
  }

  async function performDelete() {
    const target = deleteTarget
    if (!target) return
    setDeleting(true)
    try {
      const live = sessions.find((s) => s.host_id === target.id && !s.is_local)
      if (live) await closeSessionById(live.id)
      await forgetHostSecrets(target.id)
      await deleteHost(target.id)
      await refreshHosts()
      if (activeHostId === target.id) setActiveHostId(null)
      setDeleteTarget(null)
    } catch (ex: unknown) {
      toast.error(ex instanceof Error ? ex.message : String(ex))
    } finally {
      setDeleting(false)
    }
  }

  function onEdit(id: string) {
    const h = hosts.find((x) => x.id === id)
    if (!h) return
    setEditingHost(h)
    setModal(true)
  }

  function openAdd() {
    setEditingHost(null)
    setModal(true)
  }

  function closeHostModal() {
    setModal(false)
    setEditingHost(null)
  }

  function onSelectHost(id: string) {
    desiredActiveHostRef.current = id
    setActiveHostId(id)
    const live = sessionsRef.current.find((s) => s.host_id === id && !s.is_local)
    if (live) setActiveSessionId(live.id)
  }

  function onSelectSessionTab(sessionId: string) {
    setActiveSessionId(sessionId)
    const s = sessionsRef.current.find((x) => x.id === sessionId)
    if (s && !s.is_local) {
      desiredActiveHostRef.current = s.host_id
      setActiveHostId(s.host_id)
    } else {
      desiredActiveHostRef.current = null
    }
  }

  const tabSessions = useMemo(
    () => [...sessions].sort((a, b) => Number(!!b.is_local) - Number(!!a.is_local)),
    [sessions],
  )

  const terminalLayoutKey = `${agentDock}:${rightCollapsed ? 0 : 1}:${agentDock === 'bottom' && !rightCollapsed ? agentBottomH : 0}`

  return (
    <div className="app">
      <header className="app-topbar">
        <div
          className="app-drag-region"
          role="presentation"
          aria-hidden="true"
          onPointerDown={onTopStripPointerDown}
          title="Double-click to zoom · drag to move"
        />
        <div className="app-topbar-tabs">
          <SessionTabs
            sessions={tabSessions}
            hosts={hosts}
            activeSessionId={activeSessionId}
            onSelect={onSelectSessionTab}
            onClose={(id) => void closeSessionById(id)}
            localLabel={t('localSession')}
          />
        </div>
        <div className="app-topbar-actions">
          <UpdateControl />
          <IconButton
            className="agent-fold-top"
            chrome
            size="sm"
            label={rightCollapsed ? t('expandAgent') : t('collapseAgent')}
            onClick={toggleRight}
            icon={
              rightCollapsed ? (
                <IconChevronLeft size={16} />
              ) : (
                <IconChevronRight size={16} />
              )
            }
          />
        </div>
      </header>
      <div
        ref={workspaceRef}
        className={[
          'workspace',
          leftCollapsed ? 'left-collapsed' : '',
          rightCollapsed ? 'right-collapsed' : '',
          agentDock === 'bottom' ? 'agent-dock-bottom' : '',
          agentResizing ? 'is-agent-resizing' : '',
          agentColResizing ? 'is-agent-col-resizing' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={
          {
            // Always feed the width so the right dock can be dragged; height only
            // matters when the Agent sits below the terminal.
            ['--agent-col' as string]: `${agentColW}px`,
            ...(agentDock === 'bottom' && !rightCollapsed
              ? { ['--agent-bottom-h' as string]: `${agentBottomH}px` }
              : {}),
          } as CSSProperties
        }
      >
        <HostSidebar
          hosts={hosts}
          activeHostId={activeHostId}
          sessionHostIds={sessionHostIds}
          connectingHostIds={connectingHostIds}
          collapsed={leftCollapsed}
          onToggleCollapse={toggleLeft}
          onRefresh={() => void refreshHosts()}
          onAdd={openAdd}
          onEdit={onEdit}
          onSelect={onSelectHost}
          onConnect={(id) => onConnect(id)}
          onDisconnect={(id) => void onDisconnectHost(id)}
          onDelete={(id) => void onDelete(id)}
          onHelp={() => setHelpOpen(true)}
          onSettings={() => setSettingsOpen(true)}
          onFleet={() => setFleetOpen(true)}
        />

        <div className="center-stack">
          <div className="terminal-stack">
            {tabSessions.length === 0 ? (
              <TerminalPane sessionId={null} remoteLabel={undefined} active layoutKey={terminalLayoutKey} />
            ) : (
              tabSessions.map((s) => (
                <div
                  key={s.id}
                  className={`term-slot${s.id === activeSessionId ? ' is-active' : ''}`}
                  hidden={s.id !== activeSessionId}
                >
                  <TerminalPane
                    sessionId={s.id}
                    remoteLabel={
                      s.is_local
                        ? t('localSession')
                        : s.remote || hosts.find((h) => h.id === s.host_id)?.name
                    }
                    active={s.id === activeSessionId}
                    layoutKey={terminalLayoutKey}
                    linkEpoch={linkEpochs[s.id] ?? 0}
                    onTransportLost={onTransportLost}
                  />
                </div>
              ))
            )}
          </div>
        </div>

        <div className="agent-stack">
          {agentDock === 'bottom' && !rightCollapsed ? (
            <button
              type="button"
              className={`agent-resize-handle${agentResizing ? ' is-dragging' : ''}`}
              aria-label="Resize agent panel"
              aria-orientation="horizontal"
              aria-valuemin={AGENT_BOTTOM_MIN}
              aria-valuemax={Math.max(
                AGENT_BOTTOM_MIN,
                Math.floor((workspaceRef.current?.clientHeight || 0) * AGENT_BOTTOM_MAX_RATIO) || 480,
              )}
              aria-valuenow={agentBottomH}
              onPointerDown={onAgentResizePointerDown}
              onPointerMove={onAgentResizePointerMove}
              onPointerUp={onAgentResizePointerUp}
              onPointerCancel={onAgentResizePointerUp}
            />
          ) : null}
          {agentDock === 'right' && !rightCollapsed ? (
            <button
              type="button"
              className={`agent-col-resize-handle${agentColResizing ? ' is-dragging' : ''}`}
              aria-label="Resize agent panel width"
              aria-orientation="vertical"
              aria-valuemin={AGENT_COL_MIN}
              aria-valuemax={Math.max(
                AGENT_COL_MIN,
                Math.floor((workspaceRef.current?.clientWidth || 0) * AGENT_COL_MAX_RATIO) || 720,
              )}
              aria-valuenow={agentColW}
              onPointerDown={onAgentColResizePointerDown}
              onPointerMove={onAgentColResizePointerMove}
              onPointerUp={onAgentColResizePointerUp}
              onPointerCancel={onAgentColResizePointerUp}
            />
          ) : null}
          {tabSessions.length === 0 ? (
            <AgentPanel
              session={null}
              collapsed={rightCollapsed}
              dock={agentDock}
              onToggleDock={toggleAgentDock}
            />
          ) : (
            tabSessions.map((s) => (
              <div
                key={s.id}
                className={`agent-slot${s.id === activeSessionId ? ' is-active' : ''}`}
                hidden={s.id !== activeSessionId}
              >
                <AgentPanel
                  session={s}
                  collapsed={rightCollapsed}
                  dock={agentDock}
                  onToggleDock={toggleAgentDock}
                />
              </div>
            ))
          )}
        </div>
      </div>

      <AddHostModal
        open={modal}
        host={editingHost}
        hosts={hosts}
        onClose={closeHostModal}
        onCreated={(h) => {
          void refreshHosts().then(() => setActiveHostId(h.id))
        }}
        onUpdated={(h) => {
          void refreshHosts().then(() => setActiveHostId(h.id))
        }}
      />
      <HostKeyModal
        open={!!hostKey}
        info={hostKey}
        busy={!!pendingConnect && connectingHostIds.has(pendingConnect.hostId)}
        onReject={() => {
          dismissInteractive()
        }}
        onAccept={() => {
          if (!pendingConnect || !hostKey) return
          const replace = hostKey.code === 'host_key_mismatch'
          void connectWithPassword(
            pendingConnect.hostId,
            {
              password: pendingConnect.password,
              jumpPassword: pendingConnect.jumpPassword,
              jumpPasswords: pendingConnect.jumpPasswords,
            },
            // Trust exactly the fingerprint the user just reviewed. Using the
            // blanket accept flag here would also trust the target (or another
            // hop) without ever showing its key.
            {
              trust_host_key: {
                host: hostKey.host,
                port: hostKey.port,
                public_key: hostKey.public_key,
              },
              replace_host_key: replace,
            },
            { activate: pendingConnect.activate !== false, reuseSessionId: pendingConnect.reuseSessionId },
          )
        }}
      />
      <ConnectPasswordModal
        open={!!pwHost}
        host={pwHost}
        jumpHost={pwJumpHost}
        jumpHostsNeedingPw={pwJumpHostsNeed}
        needTargetPassword={pwNeedTarget}
        needJumpPassword={pwNeedJump}
        jumpPasswordOptional={pwJumpOptional}
        busy={!!pwHost && connectingHostIds.has(pwHost.id)}
        error={pwError}
        onClose={() => {
          if (pwHost && connectingHostIds.has(pwHost.id)) return
          dismissInteractive()
        }}
        onConnect={(creds) => {
          if (!pwHost) return
          const showing = interactiveRef.current
          const activate = showing?.kind === 'password' && showing.host.id === pwHost.id
            ? showing.activate
            : true
          const reuseSessionId = showing?.kind === 'password' && showing.host.id === pwHost.id
            ? showing.reuseSessionId
            : undefined
          void connectWithPassword(pwHost.id, creds, undefined, { activate, reuseSessionId })
        }}
      />
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <HelpModal open={helpOpen} onClose={() => setHelpOpen(false)} />
      <FleetPanel
        open={fleetOpen}
        onClose={() => setFleetOpen(false)}
        onRosterChange={() => void refreshHosts()}
      />
      <ConfirmModal
        open={!!deleteTarget}
        title={t('deleteHostTitle')}
        message={
          deleteTarget
            ? `${t('deleteHostBody')}\n${deleteTarget.name} — ${deleteTarget.user}@${deleteTarget.host}:${deleteTarget.port}`
            : ''
        }
        confirmLabel={t('delete')}
        busy={deleting}
        onConfirm={() => void performDelete()}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null)
        }}
      />
    </div>
  )
}

