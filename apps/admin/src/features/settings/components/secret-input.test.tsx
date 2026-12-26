import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { SecretInput } from './secret-input'

describe('SecretInput', () => {
  it('is password-type with show/hide toggle and saved chip, never echoes', async () => {
    const screen = await render(
      <SecretInput
        id='s'
        label='Client Secret'
        value=''
        saved
        onChange={vi.fn()}
      />,
    )
    const input = screen.container.querySelector('#s') as HTMLInputElement
    expect(input.type).toBe('password')
    expect(input.value).toBe('')
    expect(screen.container.textContent).toContain('••• Saved')
    await userEvent.click(screen.getByRole('button', { name: 'Show secret' }))
    expect(input.type).toBe('text')
    await userEvent.click(screen.getByRole('button', { name: 'Hide secret' }))
    expect(input.type).toBe('password')
  })

  it('hides the saved chip once a replacement is typed', async () => {
    const screen = await render(
      <SecretInput label='API Secret' value='new-value' saved onChange={vi.fn()} />,
    )
    expect(screen.container.textContent).not.toContain('••• Saved')
  })
})
