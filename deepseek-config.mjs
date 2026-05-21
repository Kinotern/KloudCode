import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const configPath = resolve(dirname(fileURLToPath(import.meta.url)), 'config.ini')

process.env.DISABLE_INSTALLATION_CHECKS ??= '1'
process.env.DISABLE_AUTOUPDATER ??= '1'

function parseIni(text) {
  const values = Object.create(null)
  let section = ''

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue

    const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/)
    if (sectionMatch) {
      section = sectionMatch[1].trim().toLowerCase()
      continue
    }

    const equals = trimmed.indexOf('=')
    if (equals < 0) continue

    const key = trimmed.slice(0, equals).trim().toLowerCase()
    let value = trimmed.slice(equals + 1).trim()
    if (
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) &&
      value.length >= 2
    ) {
      value = value.slice(1, -1)
    }

    values[section ? `${section}.${key}` : key] = value
  }

  return values
}

function applyProviderConfig() {
  if (!existsSync(configPath)) return

  const values = parseIni(readFileSync(configPath, 'utf8'))
  const get = (section, key) => values[`${section}.${key}`] ?? values[key]
  const normalize = value => value?.trim().toLowerCase()
  const applyEnvDefault = (name, value) => {
    if (value !== undefined && process.env[name] === undefined) {
      process.env[name] = value
    }
  }

  // ── UI settings (always applied) ──

  const fullscreen = normalize(get('ui', 'fullscreen'))
  if (fullscreen) {
    if (
      ['1', 'true', 'yes', 'on', 'full', 'fullscreen', 'fs'].includes(
        fullscreen,
      )
    ) {
      applyEnvDefault('CLAUDE_CODE_NO_FLICKER', '1')
    } else if (
      ['0', 'false', 'no', 'off', 'normal', 'windowed', 'nofs'].includes(
        fullscreen,
      )
    ) {
      applyEnvDefault('CLAUDE_CODE_NO_FLICKER', '0')
    }
  }

  const mouse = normalize(get('ui', 'mouse'))
  const disableMouse = normalize(get('ui', 'disable_mouse'))
  if (mouse) {
    if (['0', 'false', 'no', 'off', 'disabled'].includes(mouse)) {
      applyEnvDefault('CLAUDE_CODE_DISABLE_MOUSE', '1')
    } else if (['1', 'true', 'yes', 'on', 'enabled'].includes(mouse)) {
      applyEnvDefault('CLAUDE_CODE_DISABLE_MOUSE', '0')
    }
  } else if (disableMouse) {
    if (['1', 'true', 'yes', 'on'].includes(disableMouse)) {
      applyEnvDefault('CLAUDE_CODE_DISABLE_MOUSE', '1')
    } else if (['0', 'false', 'no', 'off'].includes(disableMouse)) {
      applyEnvDefault('CLAUDE_CODE_DISABLE_MOUSE', '0')
    }
  }

  // ── Provider selection ──

  const provider = normalize(get('general', 'provider'))

  if (provider === 'faia') {
    setupFaia(values)
    return
  }

  // Default: deepseek (or unset)
  setupDeepSeek(values)
}

function setupFaia(values) {
  const get = (section, key) => values[`${section}.${key}`] ?? values[key]

  const apiKey = get('faia', 'api_key')
  if (!apiKey || apiKey === 'sk-...') {
    console.error('[config] FAIA provider selected but api_key is missing in [faia] section')
    return
  }

  const model = get('faia', 'model') ?? 'gpt-5.5'
  const smallFastModel =
    get('faia', 'small_fast_model') ??
    get('faia', 'subagent_model') ??
    model

  process.env.FAIA_API_KEY = apiKey
  process.env.FAIA_UPSTREAM_BASE_URL =
    get('faia', 'base_url') ?? 'https://ai.fuckb.top/proxy/v1'
  process.env.FAIA_PROXY_PORT = get('faia', 'proxy_port') ?? '3456'
  process.env.ANTHROPIC_BASE_URL =
    get('faia', 'anthropic_base_url') ??
    `http://127.0.0.1:${process.env.FAIA_PROXY_PORT}`
  delete process.env.ANTHROPIC_AUTH_TOKEN
  process.env.ANTHROPIC_API_KEY = apiKey
  process.env.ANTHROPIC_MODEL = model
  process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = model
  process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = model
  process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = smallFastModel
  process.env.ANTHROPIC_CUSTOM_MODEL_OPTION = model
  process.env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME =
    get('faia', 'model_name') ?? model
  process.env.CLAUDE_CODE_SUBAGENT_MODEL = smallFastModel
  process.env.CLAUDE_CODE_EFFORT_LEVEL = get('faia', 'effort_level') ?? 'max'
}

function setupDeepSeek(values) {
  const get = (section, key) => values[`${section}.${key}`] ?? values[key]

  const apiKey =
    get('deepseek', 'api_key') ??
    get('deepseek', 'key') ??
    get('anthropic', 'auth_token') ??
    get('anthropic', 'api_key')

  if (!apiKey || apiKey === '<your DeepSeek API Key>' || apiKey === 'sk-...') {
    return
  }

  const model = get('deepseek', 'model') ?? 'deepseek-v4-pro[1m]'
  const smallFastModel =
    get('deepseek', 'small_fast_model') ??
    get('deepseek', 'subagent_model') ??
    'deepseek-v4-flash'

  process.env.ANTHROPIC_BASE_URL =
    get('deepseek', 'base_url') ?? 'https://api.deepseek.com/anthropic'
  process.env.ANTHROPIC_AUTH_TOKEN = apiKey
  delete process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_MODEL = model
  process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = model
  process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = model
  process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = smallFastModel
  process.env.CLAUDE_CODE_SUBAGENT_MODEL = smallFastModel
  process.env.CLAUDE_CODE_EFFORT_LEVEL = get('deepseek', 'effort_level') ?? 'max'
}

applyProviderConfig()
