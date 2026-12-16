import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
vi.mock('@tanstack/react-router', () => ({ Link: ({children}:{children?:React.ReactNode}) => <span>{children}</span> }))
import { MessageBody, copyableMessageText, isImageOnlyMessage } from './message-content'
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

describe('image bubble (Boss 2026-12-16)', () => {
  const imageMessage = {
    id: 'm2', body: '[image]', kind: 'inbound',
    attachment: { kind: 'image', url: '/images/favicon.png', status: 'ok' },
  } as unknown as InboxMessage
  it('placeholder body never renders under the photo', async () => {
    const screen = await render(<MessageBody message={imageMessage} onReply={vi.fn()} />)
    await expect.element(screen.getByRole('img')).toBeVisible()
    expect(document.body.textContent).not.toContain('[image]')
    expect(document.body.textContent).not.toContain('Remove media')
    expect(isImageOnlyMessage(imageMessage)).toBe(true)
    expect(copyableMessageText(imageMessage)).toBe('')
  })
  it('a real caption still renders and is copyable', async () => {
    const captioned = { ...imageMessage, body: 'Ei design ta chai' } as unknown as InboxMessage
    const screen = await render(<MessageBody message={captioned} onReply={vi.fn()} />)
    await expect.element(screen.getByText('Ei design ta chai')).toBeVisible()
    expect(isImageOnlyMessage(captioned)).toBe(false)
    expect(copyableMessageText(captioned)).toBe('Ei design ta chai')
  })
  it('bubble is select-none and right-click/long-press menu wins over browser callout', async () => {
    const onLongPress = vi.fn()
    const screen = await render(<MessageBody message={message} onReply={vi.fn()} onLongPress={onLongPress} />)
    const bubble = screen.getByText('Hello').element().closest('span.group') as HTMLElement
    expect(bubble.className).toContain('select-none')
    expect(bubble.className).toContain('[-webkit-touch-callout:none]')
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    bubble.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
    expect(onLongPress).toHaveBeenCalledWith(message)
  })
})
