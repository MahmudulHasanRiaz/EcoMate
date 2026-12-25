import { describe, expect, it } from 'vitest'
import {
  deriveMfaSetupState,
  isOwnerRole,
  isTwoFactorChallenge,
  normalizeTenantMfaPolicy,
} from './mfa-policy'

describe('deriveMfaSetupState matrix (policy x enrolled x prompt)', () => {
  const policies = ['required', 'optional', 'disabled'] as const
  it('enrolled always challenges: no prompt, never skippable', () => {
    for (const mfaPolicy of policies) {
      for (const mfaSetupPrompt of [true, false]) {
        const d = deriveMfaSetupState({ mfaEnabled: true, mfaPolicy, mfaSetupPrompt })
        expect(d.state).toBe('enrolled')
        expect(d.prompt).toBe(false)
        expect(d.canSkip).toBe(false)
      }
    }
  })
  it('required + prompt: no skip; required + grace: straight in', () => {
    expect(
      deriveMfaSetupState({ mfaPolicy: 'required', mfaSetupPrompt: true }),
    ).toMatchObject({ state: 'setup-required', canSkip: false, required: true })
    expect(
      deriveMfaSetupState({ mfaPolicy: 'required', mfaSetupPrompt: false }),
    ).toMatchObject({ state: 'none', prompt: false, required: true })
  })
  it('optional + prompt: skip allowed; no prompt: straight in', () => {
    expect(
      deriveMfaSetupState({ mfaPolicy: 'optional', mfaSetupPrompt: true }),
    ).toMatchObject({ state: 'setup-optional', canSkip: true })
    expect(
      deriveMfaSetupState({ mfaPolicy: 'optional', mfaSetupPrompt: false }),
    ).toMatchObject({ state: 'none', canSkip: false })
  })
  it('disabled never prompts', () => {
    for (const mfaSetupPrompt of [true, false]) {
      expect(
        deriveMfaSetupState({ mfaPolicy: 'disabled', mfaSetupPrompt }),
      ).toMatchObject({ state: 'none', prompt: false, canSkip: false })
    }
  })
  it('missing fields default from mfaRequired', () => {
    expect(deriveMfaSetupState({ mfaRequired: true }).state).toBe('setup-required')
    expect(deriveMfaSetupState({}).state).toBe('none')
  })
})

describe('normalizeTenantMfaPolicy', () => {
  it('defaults every missing field', () => {
    const d = normalizeTenantMfaPolicy(null)
    expect(d.policy.owner).toBe('optional')
    expect(d.platformForce).toEqual({ owner: 'inherit', admin: 'inherit' })
    expect(d.effective.customer).toBe('optional')
    const e = normalizeTenantMfaPolicy({
      policy: { owner: 'required', employee: 'disabled' },
      platformForce: { owner: 'required' },
      effective: { owner: 'required' },
    })
    expect(e.policy).toMatchObject({ owner: 'required', employee: 'disabled' })
    expect(e.platformForce.owner).toBe('required')
    expect(e.effective.admin).toBe('optional')
  })
})

describe('helpers', () => {
  it('owner role aliases', () => {
    expect(isOwnerRole('owner')).toBe(true)
    expect(isOwnerRole('superadmin')).toBe(true)
    expect(isOwnerRole('admin')).toBe(false)
  })
  it('challenge shapes', () => {
    expect(isTwoFactorChallenge({ twoFactorRedirect: true }, null)).toBe(true)
    expect(isTwoFactorChallenge(null, { code: 'TWO_FACTOR_REQUIRED' })).toBe(true)
    expect(
      isTwoFactorChallenge(null, { body: { code: 'TWO_FACTOR_REQUIRED' } }),
    ).toBe(true)
    expect(isTwoFactorChallenge(null, { code: 'INVALID_CODE' })).toBe(false)
    expect(isTwoFactorChallenge({ user: {} }, null)).toBe(false)
  })
})
