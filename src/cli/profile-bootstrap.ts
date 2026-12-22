/**
 * Idempotent bootstrap of the minimal @deepseek-ai/dsh-base profile under $DSH_HOME/profiles/dsh-cli.
 * Never touches $DSH_HOME/cordis.patch.yml, $DSH_HOME/.credentials.yaml, or any other profile.
 */

import fs from 'node:fs'
import path from 'node:path'

export const DSH_CLI_PROFILE_NAME = 'dsh-cli'

const MINIMAL_PROFILE_MANIFEST = {
  private: true,
  dsh: {
    profile: {
      bundles: ['@deepseek-ai/dsh-base'],
    },
  },
}

export interface ProfileBootstrapResult {
  profileName: string
  profileDir: string
  manifestPath: string
  created: boolean
}

export function ensureBaseProfile(dshHome: string, profileName = DSH_CLI_PROFILE_NAME): ProfileBootstrapResult {
  const profileDir = path.join(dshHome, 'profiles', profileName)
  const manifestPath = path.join(profileDir, 'package.json')
  if (fs.existsSync(manifestPath)) {
    return { profileName, profileDir, manifestPath, created: false }
  }
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(manifestPath, `${JSON.stringify(MINIMAL_PROFILE_MANIFEST, null, 2)}\n`, { mode: 0o600 })
  return { profileName, profileDir, manifestPath, created: true }
}
