/** Who can use each connection, whose account it is, and whether the viewer may change that. */
import type { ComposioConnection, Connector, ConnectionsResp, Host, Member } from './api'

export type Audience = { kind: 'everyone' } | { kind: 'you' } | { kind: 'member'; name: string }
export type AccountOwner = { kind: 'company' } | { kind: 'you' } | { kind: 'member'; name: string }

export type ConnectionSource =
  | { type: 'company-app'; app: ComposioConnection }
  | { type: 'own-app'; app: ComposioConnection }
  | { type: 'borrowed-app'; app: NonNullable<ConnectionsResp['teamShared']>[number] }
  | { type: 'connector'; connector: Connector }
  | { type: 'host'; host: Host }

export interface ConnectionItem {
  id: string
  brand: string
  title: string
  kind: string
  detail: string
  /** Full technical detail, for the tooltip. */
  hint: string
  audience: Audience
  owner: AccountOwner
  /** Who is left with access once it is no longer everyone's. null = one person, not known yet. */
  narrowsTo: Audience | null
  canChangeAudience: boolean
  canManage: boolean
  expired: boolean
  disabled: boolean
  source: ConnectionSource
}

const WORDS: Record<string, string> = {
  airtable: 'Airtable', api: 'API', clickup: 'ClickUp', dataforseo: 'DataForSEO', github: 'GitHub', gitlab: 'GitLab',
  googlecalendar: 'Google Calendar', googledocs: 'Google Docs', googledrive: 'Google Drive', googlesheets: 'Google Sheets',
  hubspot: 'HubSpot', linkedin: 'LinkedIn', mcp: 'MCP', onedrive: 'OneDrive', posthog: 'PostHog', quickbooks: 'QuickBooks',
  sendgrid: 'SendGrid', whatsapp: 'WhatsApp', youtube: 'YouTube',
}

/** `google_search_console` → `Google Search Console`. */
export function appName(slug: string): string {
  return slug.split(/[_-]+/).filter(Boolean).map((w) => WORDS[w.toLowerCase()] ?? w[0].toUpperCase() + w.slice(1)).join(' ')
}

const isActive = (status: string) => status.toUpperCase() === 'ACTIVE'

/** Composio's auto handle (`gmail_comma-hugh`) without the app prefix, or the alias a person set. */
function handleOf(app: { name?: string; toolkit: string }): string {
  if (!app.name || app.name === app.toolkit) return ''
  const prefix = app.toolkit.toLowerCase()
  const name = app.name
  return name.toLowerCase().startsWith(prefix) && /[_-]/.test(name[prefix.length] ?? '') ? name.slice(prefix.length + 1) : name
}

function endpointOf(url: string): string {
  try { return new URL(url).host } catch { return url || 'per-user session' }
}

export function buildConnections({ me, connectors, hosts, conns, members }: {
  me: Member | null
  connectors: Connector[]
  hosts: Host[]
  conns: ConnectionsResp | null
  members: Member[]
}): ConnectionItem[] {
  const isAdmin = me?.role === 'owner' || me?.role === 'admin'
  const everyone: Audience = { kind: 'everyone' }
  const you = { kind: 'you' } as const
  const person = (id: string | undefined, fallback = 'a teammate') => {
    if (id && id === me?.id) return you
    const m = members.find((x) => x.id === id)
    return { kind: 'member' as const, name: m?.name || m?.email || fallback }
  }

  const apps = [...(conns?.company ?? []), ...(conns?.mine ?? []), ...(conns?.teamShared ?? [])]
  const appBase = (app: { id: string; toolkit: string; status: string; name?: string; account?: string }) => {
    const handle = handleOf(app)
    const hasTwin = apps.some((a) => a.id !== app.id && a.toolkit === app.toolkit)
    return {
      id: app.id,
      brand: app.toolkit,
      title: appName(app.toolkit),
      kind: hasTwin && handle ? `App via Composio · ${handle}` : 'App via Composio',
      detail: app.account || 'Account not checked yet',
      hint: [app.account, handle, app.status.toLowerCase()].filter(Boolean).join(' · '),
      expired: !isActive(app.status),
      disabled: false,
    }
  }

  const companyApps = (conns?.company ?? []).map((app): ConnectionItem => {
    const holder = app.claimedBy ? person(app.claimedByMember, app.claimedBy) : null
    const match = app.account ? members.find((m) => m.email.toLowerCase() === app.account!.toLowerCase()) : undefined
    return {
      ...appBase(app),
      audience: holder ?? everyone,
      owner: holder ?? { kind: 'company' },
      narrowsTo: holder ?? (match ? person(match.id) : null),
      // Giving access back must stay possible on an expired app; narrowing a dead one is pointless.
      canChangeAudience: isAdmin && (isActive(app.status) || !!holder),
      canManage: isAdmin,
      source: { type: 'company-app', app },
    }
  })

  const ownApps = (conns?.mine ?? []).map((app): ConnectionItem => ({
    ...appBase(app),
    audience: app.shared ? everyone : you,
    owner: you,
    narrowsTo: you,
    canChangeAudience: isActive(app.status) || !!app.shared,
    canManage: true,
    source: { type: 'own-app', app },
  }))

  const borrowedApps = (conns?.teamShared ?? []).filter((a) => a.ownerEmail !== conns?.me).map((app): ConnectionItem => {
    const owner = person(app.ownerMemberId, app.ownerEmail)
    return {
      ...appBase(app),
      audience: everyone,
      owner,
      narrowsTo: owner,
      canChangeAudience: isAdmin,
      canManage: false,
      source: { type: 'borrowed-app', app },
    }
  })

  // Admins are sent teammates' unshared connections too. The page has never listed them, so neither do we.
  const isListed = (x: { scope: string; shared: boolean; ownerMemberId?: string }) =>
    x.scope === 'org' || x.shared || (!!me && x.ownerMemberId === me.id)
  const scoped = (x: { scope: string; shared: boolean; ownerMemberId?: string }) => {
    const owner = x.scope === 'org' ? null : person(x.ownerMemberId)
    const canManage = isAdmin || owner?.kind === 'you'
    return {
      audience: !owner || x.shared ? everyone : owner,
      owner: owner ?? { kind: 'company' as const },
      narrowsTo: owner,
      canChangeAudience: !!owner && canManage,
      canManage,
    }
  }

  const servers = connectors.filter(isListed).map((connector): ConnectionItem => {
    const c = connector
    const command = `${c.command} ${c.args.join(' ')}`.trim()
    return {
      ...scoped(c),
      id: c.id,
      brand: c.type,
      title: c.label,
      kind: 'MCP server',
      detail: c.transport === 'stdio' ? command : endpointOf(c.url),
      hint: [c.transport === 'stdio' ? command : `${c.transport} ${c.url}`, ...c.envKeys, ...c.headerKeys].join(' · '),
      expired: false,
      disabled: !c.enabled,
      source: { type: 'connector', connector },
    }
  })

  const reachableHosts = hosts.filter((h) => !h.proposed && isListed(h)).map((host): ConnectionItem => ({
    ...scoped(host),
    id: host.id,
    brand: host.protocol === 'any' ? 'host' : host.protocol,
    title: host.name,
    kind: `Host · ${host.protocol === 'any' ? 'any protocol' : host.protocol}`,
    detail: host.match,
    hint: [host.match, host.credential].filter(Boolean).join(' · '),
    expired: false,
    disabled: !host.enabled,
    source: { type: 'host', host },
  }))

  return [...companyApps, ...ownApps, ...borrowedApps, ...servers, ...reachableHosts]
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
}

export interface ConnectionGroup { audience: Audience; items: ConnectionItem[] }

/** Everyone, then only you, then one group per other person. The first two are always present. */
export function groupByAudience(items: ConnectionItem[]): ConnectionGroup[] {
  const names = [...new Set(items.flatMap((i) => (i.audience.kind === 'member' ? [i.audience.name] : [])))].sort()
  return [
    { audience: { kind: 'everyone' }, items: items.filter((i) => i.audience.kind === 'everyone') },
    { audience: { kind: 'you' }, items: items.filter((i) => i.audience.kind === 'you') },
    ...names.map((name) => ({
      audience: { kind: 'member' as const, name },
      items: items.filter((i) => i.audience.kind === 'member' && i.audience.name === name),
    })),
  ]
}

export function audienceLabel(a: Audience): string {
  return a.kind === 'everyone' ? 'Everyone' : a.kind === 'you' ? 'Only you' : `Only ${a.name}`
}

export function ownerLabel(o: AccountOwner): string {
  return o.kind === 'company' ? 'Company' : o.kind === 'you' ? 'Your account' : `${o.name}’s account`
}

/** Who an agent using this acts as, or '' where that isn't a person or account (a host, an org server). */
export function accountPhrase(item: ConnectionItem): string {
  if (item.source.type === 'host') return ''
  if (item.owner.kind === 'company') return item.source.type === 'company-app' ? item.source.app.account ?? '' : ''
  return item.owner.kind === 'you' ? 'you' : item.owner.name
}

/** What to confirm before a change the menu makes look smaller than it is. '' = nothing to add. */
export function audienceWarning(item: ConnectionItem, everyone: boolean): string {
  const { source, owner } = item
  // Releasing a claim opens one person's own account to the whole fleet.
  if (everyone && source.type === 'company-app' && owner.kind !== 'company') {
    return `Let every agent use ${item.title}?\n\nThey act as ${accountPhrase(item)}${source.app.account ? ` (${source.app.account})` : ''} on that account.`
  }
  // A teammate's unshared connection isn't listed here, so the row leaves the page and can't be put back from it.
  if (!everyone && source.type !== 'company-app' && owner.kind === 'member') {
    return `Limit ${item.title} to ${owner.name}?\n\nEvery other agent loses it, and it leaves this page. Only ${owner.name} can share it again.`
  }
  return ''
}

export function matchesSearch(query: string, ...texts: string[]): boolean {
  const q = query.trim().toLowerCase()
  return !q || texts.some((t) => t.toLowerCase().includes(q))
}
