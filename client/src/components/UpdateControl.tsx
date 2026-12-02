import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useI18n } from '../i18n'
import { IconButton, IconCloudDownload, IconX } from './icons'

type Phase =
  | 'checking'
  | 'uptodate'
  | 'desktop-only'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'check-error'
  | 'download-error'
  | 'install-error'

type DownloadEvent =
  | { event: 'Started'; data: { contentLength?: number } }
  | { event: 'Progress'; data: { chunkLength: number } }
  | { event: 'Finished' }

type UpdateHandle = {
  version: string
  currentVersion: string
  date?: string
  body?: string
  download: (
    onEvent?: (event: DownloadEvent) => void,
    options?: { headers?: Record<string, string> },
  ) => Promise<void>
  install: (options?: { restartAfterInstall?: boolean }) => Promise<void>
}

type ReleaseInfo = {
  version: string
  currentVersion: string
  date?: string
  notes: string
}

function inTauri(): boolean {
  if (typeof window === 'undefined') return false
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown; __TAURI__?: unknown }
  return !!(w.__TAURI_INTERNALS__ || w.__TAURI__)
}

function percent(loaded: number, total?: number): number | null {
  if (!total || total <= 0) return null
  return Math.max(0, Math.min(100, Math.round((loaded / total) * 100)))
}

/**
 * Header control for the Tauri updater.
 * The download keeps running after the dialog closes; Install & Restart
 * applies the package already on disk and relaunches the app.
 */
export function UpdateControl() {
  const { t, locale } = useI18n()
  const updateRef = useRef<UpdateHandle | null>(null)
  const phaseRef = useRef<Phase>('checking')
  const [phase, setPhase] = useState<Phase>('checking')
  const [open, setOpen] = useState(false)
  const [info, setInfo] = useState<ReleaseInfo | null>(null)
  const [loaded, setLoaded] = useState(0)
  const [total, setTotal] = useState<number | undefined>(undefined)
  const [error, setError] = useState('')

  const setPhaseBoth = useCallback((next: Phase) => {
    phaseRef.current = next
    setPhase(next)
  }, [])

  const remember = useCallback((update: UpdateHandle) => {
    updateRef.current = update
    setInfo({
      version: update.version,
      currentVersion: update.currentVersion,
      date: update.date,
      notes: (update.body || '').trim(),
    })
  }, [])

  const checkNow = useCallback(async () => {
    if (phaseRef.current === 'downloading' || phaseRef.current === 'ready' || phaseRef.current === 'installing') {
      return
    }
    if (!inTauri()) {
      setPhaseBoth('desktop-only')
      return
    }
    setError('')
    setPhaseBoth('checking')
    try {
      const { check } = await import('@tauri-apps/plugin-updater')
      // github.com is not reachable here. The manifest lives in the repo and
      // the raw media type returns the file instead of the contents API wrapper.
      const update = await check({
        headers: { Accept: 'application/vnd.github.raw' },
      })
      if (!update) {
        updateRef.current = null
        setInfo(null)
        setPhaseBoth('uptodate')
        return
      }
      remember(update as UpdateHandle)
      setPhaseBoth('available')
    } catch (ex) {
      updateRef.current = null
      setError(ex instanceof Error ? ex.message : String(ex))
      setPhaseBoth('check-error')
    }
  }, [remember, setPhaseBoth])

  useEffect(() => {
    void checkNow()
  }, [checkNow])

  const beginDownload = useCallback(async () => {
    const update = updateRef.current
    if (!update || phaseRef.current === 'downloading' || phaseRef.current === 'installing') return
    setError('')
    setLoaded(0)
    setTotal(undefined)
    setPhaseBoth('downloading')
    let seen = 0
    let size: number | undefined
    try {
      await update.download((event) => {
        if (event.event === 'Started') {
          size = event.data.contentLength
          setTotal(size)
          setLoaded(0)
        } else if (event.event === 'Progress') {
          seen += event.data.chunkLength
          setLoaded(seen)
          setTotal(size)
        }
      }, {
        headers: { Accept: 'application/octet-stream' },
      })
      setPhaseBoth('ready')
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : String(ex))
      setPhaseBoth('download-error')
    }
  }, [setPhaseBoth])

  const installAndRestart = useCallback(async () => {
    const update = updateRef.current
    if (!update || phaseRef.current !== 'ready') return
    setError('')
    setPhaseBoth('installing')
    try {
      const windows = /Windows/i.test(navigator.userAgent)
      // Windows installer exits the app and restarts it. macOS and Linux
      // replace the bundle, then the process plugin relaunches it.
      await update.install(windows ? { restartAfterInstall: true } : undefined)
      if (!windows) {
        const { relaunch } = await import('@tauri-apps/plugin-process')
        await relaunch()
      }
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : String(ex))
      setPhaseBoth('install-error')
    }
  }, [setPhaseBoth])

  const hasUpdate = phase === 'available' || phase === 'downloading' || phase === 'ready' || phase === 'installing' || phase === 'download-error' || phase === 'install-error'
  const pct = percent(loaded, total)
  const when = info?.date ? formatDate(info.date, locale) : ''
  const installing = phase === 'installing'

  let actionLabel = t('updateDownload')
  if (phase === 'downloading') {
    actionLabel = pct == null ? t('updateDownloading') : `${t('updateDownloading')} ${pct}%`
  } else if (phase === 'ready' || phase === 'install-error') {
    actionLabel = t('updateInstallRestart')
  } else if (phase === 'installing') {
    actionLabel = t('updateInstalling')
  } else if (phase === 'check-error') {
    actionLabel = t('updateRetry')
  } else if (phase === 'download-error') {
    actionLabel = t('updateRetry')
  }

  const showAction = hasUpdate || phase === 'check-error'

  const dialog = open ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={installing ? undefined : () => setOpen(false)}
        >
          <div
            className="modal update-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="update-dialog-title"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !installing) setOpen(false)
            }}
          >
            <header className="modal-header">
              <strong id="update-dialog-title">
                {hasUpdate ? t('updateAvailable') : t('updateTitle')}
              </strong>
              <IconButton
                chrome
                size="sm"
                label={t('close')}
                disabled={installing}
                onClick={() => setOpen(false)}
                icon={<IconX size={14} />}
              />
            </header>
            <div className="modal-body update-modal-body">
              {phase === 'checking' ? <p>{t('updateChecking')}</p> : null}
              {phase === 'desktop-only' ? <p>{t('updateDesktopOnly')}</p> : null}
              {phase === 'uptodate' ? <p>{t('updateUpToDate')}</p> : null}
              {phase === 'check-error' ? (
                <p className="error-text">{error || t('updateCheckFailed')}</p>
              ) : null}
              {hasUpdate && info ? (
                <>
                  <dl className="update-meta">
                    <div>
                      <dt>{t('updateCurrentVersion')}</dt>
                      <dd>{info.currentVersion}</dd>
                    </div>
                    <div>
                      <dt>{t('updateNewVersion')}</dt>
                      <dd>{info.version}{when ? ` · ${when}` : ''}</dd>
                    </div>
                  </dl>
                  <p className="update-notes-label">{t('updateNotes')}</p>
                  <div className="update-notes">
                    {info.notes || t('updateNoNotes')}
                  </div>
                  {phase === 'downloading' ? (
                    <div
                      className={`update-progress${pct == null ? ' is-indeterminate' : ''}`}
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pct ?? undefined}
                      aria-label={actionLabel}
                    >
                      <span style={pct == null ? undefined : { width: `${pct}%` }} />
                    </div>
                  ) : null}
                  {phase === 'download-error' ? (
                    <p className="error-text">{error || t('updateDownloadFailed')}</p>
                  ) : null}
                  {phase === 'install-error' ? (
                    <p className="error-text">{error || t('updateInstallFailed')}</p>
                  ) : null}
                </>
              ) : null}
            </div>
            <footer className="modal-footer modal-actions">
              <button
                type="button"
                className="btn md ghost"
                disabled={installing}
                onClick={() => setOpen(false)}
              >
                {t('close')}
              </button>
              {showAction ? (
                <button
                  type="button"
                  className="btn md primary"
                  disabled={phase === 'downloading' || phase === 'installing'}
                  onClick={() => {
                    if (phase === 'check-error') {
                      void checkNow()
                      return
                    }
                    if (phase === 'ready' || phase === 'install-error') {
                      void installAndRestart()
                      return
                    }
                    void beginDownload()
                  }}
                >
                  {actionLabel}
                </button>
              ) : null}
            </footer>
          </div>
        </div>
  ) : null

  return (
    <>
      <IconButton
        className={`app-update-btn${hasUpdate ? ' is-available' : ''}`}
        chrome
        size="sm"
        label={hasUpdate ? t('updateAvailable') : t('updateCheck')}
        onClick={() => setOpen(true)}
        icon={<IconCloudDownload size={16} />}
      />
      {dialog ? createPortal(dialog, document.body) : null}
    </>
  )
}

function formatDate(iso: string, locale: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(d)
  } catch {
    return ''
  }
}
