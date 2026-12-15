import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}))

import { MessageBody } from './message-content'
import type { InboxMessage } from './api'

const message = {
  id: 'm1',
  body: 'Hello',
  direction: 'INBOUND',
  kind: 'text',
} as unknown as InboxMessage

describe('MessageBody mention reply', () => {
  it('shows a tappable reply button without hover and fires onReply', async () => {
    const onReply = vi.fn()
    const screen = await render(<MessageBody message={message} onReply={onReply} />)
    const button = screen.getByRole('button', { name: 'Reply to this message' })
    await expect.element(button).toBeVisible()
    await userEvent.click(button)
    expect(onReply).toHaveBeenCalledWith(message)
  })
})
