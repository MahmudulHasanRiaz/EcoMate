import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
vi.mock('@tanstack/react-router', () => ({ Link: ({children}:{children?:React.ReactNode}) => <span>{children}</span> }))
import { MessageBody } from './message-content'
import type { InboxMessage } from './api'
const message = { id:'m1', body:'Hello', direction:'INBOUND', kind:'text' } as unknown as InboxMessage
describe('MessageBody mention reply', () => {
  it('mobile clean: reply button desktop-hover only', async () => {
    const screen = await render(<MessageBody message={message} onReply={vi.fn()} />)
    const button = screen.getByRole('button', { name: 'Reply to this message' })
    await expect.element(button).toHaveClass(/hidden/)
    await expect.element(button).toHaveClass(/md:block/)
  })
  it('long-press opens reactions', async () => {
    try {
      const onLongPress = vi.fn(); const onReply = vi.fn()
      const screen = await render(<MessageBody message={message} onReply={onReply} onLongPress={onLongPress} />)
      const bubble = screen.getByText('Hello').element().closest('span.group') as HTMLElement
      bubble.dispatchEvent(new TouchEvent('touchstart', { bubbles:true, touches:[new Touch({identifier:1,target:bubble,clientX:10,clientY:10})] }))
      await new Promise((r) => setTimeout(r, 600))
      expect(onLongPress).toHaveBeenCalledWith(message)
      expect(onReply).not.toHaveBeenCalled()
    } finally { /* real timers */ }
  })
})
