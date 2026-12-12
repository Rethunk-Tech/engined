/** The host checks the doctor runs whatever the config holds: docker, BuildKit, the GPU devices, the keyring. */
import { DOCKER_ACCESS_FIX } from './dockerCommands.ts'
import type { DoctorDeps } from './doctor.ts'

export interface DoctorCheck {
  id: string
  ok: boolean
  detail: string
  /** What to run or change; present only on a failure. */
  fix?: string
  /** Set when the check did not run, with `detail` saying why; a skipped check is not a failure. */
  skipped?: boolean
  /** Set by `unneeded`: this config does not need the check, but it failed, so an engine that does would not run. */
  wouldFail?: boolean
}

export const pass = (id: string, detail: string): DoctorCheck => ({ id, ok: true, detail })
export const fail = (id: string, detail: string, fix: string): DoctorCheck => ({
  id,
  ok: false,
  detail,
  fix,
})
export const skip = (id: string, detail: string): DoctorCheck => ({
  id,
  ok: true,
  skipped: true,
  detail,
})

/** A check the config does not need still runs, so the engine that would fail is named before anyone adds it. */
export function unneeded(check: DoctorCheck, why: string, later: string): DoctorCheck {
  return check.ok
    ? check
    : {
        ...check,
        ok: true,
        skipped: true,
        wouldFail: true,
        detail: `${why}, but ${later} would fail: ${check.detail}`,
      }
}

const BUILDX_FIX =
  "install docker-buildx (Debian, Ubuntu, Fedora, Arch) or docker-buildx-plugin (Docker's own repository)"

/** kokoro, chatterbox and comfy build with --build-context, which the legacy builder rejects. */
export async function buildxCheck(deps: DoctorDeps, docker: DoctorCheck): Promise<DoctorCheck> {
  if (!docker.ok) {
    return skip('buildx', 'docker is not reachable')
  }
  const res = await deps.run('docker', ['buildx', 'version'])
  return res.exitCode === 0
    ? pass('buildx', res.stdout.trim().split('\n')[0] ?? 'present')
    : fail(
        'buildx',
        `docker has no BuildKit, so images that build with --build-context fail: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
        BUILDX_FIX,
      )
}

export async function dockerCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  const res = await deps.run('docker', ['version', '--format', '{{.Server.Version}}'])
  return res.exitCode === 0
    ? pass('docker', `reachable, server ${res.stdout.trim()}`)
    : fail(
        'docker',
        `docker did not answer: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
        DOCKER_ACCESS_FIX,
      )
}

export function deviceChecks(deps: DoctorDeps): DoctorCheck[] {
  return ['/dev/kfd', '/dev/dri'].map((path) =>
    deps.exists(path)
      ? pass(path, 'present')
      : fail(
          path,
          'missing',
          'the local model engines need an AMD GPU with the amdgpu driver; on other hardware, disable them or point spec_dir at your own images',
        ),
  )
}

export async function keyringCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  if (deps.which('secret-tool') === null) {
    return fail(
      'keyring',
      'secret-tool not on PATH',
      'install libsecret-tools (Debian, Ubuntu) or libsecret (Fedora)',
    )
  }
  // Ownership of the Secret Service name proves the session bus and a keyring daemon answer, without touching an item.
  const bus = await deps.run('busctl', ['--user', 'status', 'org.freedesktop.secrets'])
  return bus.exitCode === 0
    ? pass('keyring', 'secret-tool present and the Secret Service answers on the session bus')
    : fail(
        'keyring',
        'the session bus has no Secret Service',
        'sign in to a desktop session with an unlocked keyring (gnome-keyring or kwallet)',
      )
}
