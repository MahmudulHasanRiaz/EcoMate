import { useState, type ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { userEvent } from 'vitest/browser'
import { type Task } from '../data/schema'
import { TasksMutateDrawer } from './tasks-mutate-drawer'

vi.mock('../hooks', () => ({
  useTaskMutations: () => ({
    // Close-on-success contract: mutate invokes onSuccess like react-query.
    createTask: { isPending: false, mutate: (_d: unknown, o?: any) => o?.onSuccess?.() },
    updateTask: { isPending: false, mutate: (_d: unknown, o?: any) => o?.onSuccess?.() },
    deleteTask: { mutate: vi.fn() },
    bulkDeleteTasks: { mutate: vi.fn() },
    bulkUpdateTasks: { mutate: vi.fn() },
  }),
}))


const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

function wrap(ui: ReactElement) {
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>)
}

const MOCK_TASK = {
  id: 'task-1',
  title: 'Existing task',
  status: 'in progress',
  label: 'feature',
  priority: 'medium',
} as const satisfies Task

describe('TasksMutateDrawer', () => {
  beforeEach(() => vi.clearAllMocks())

  it('renders create title, text-less (no description)', async () => {
    const { getByRole, getByText } = await wrap(
      <TasksMutateDrawer open onOpenChange={vi.fn()} />
    )

    const title = getByRole('heading', {
      level: 2,
      name: /Create Task/i,
    })
    await expect.element(title).toBeInTheDocument()
    expect(getByText(/Add a new task/i).query()).toBeNull()
  })

  it('renders edit title and prefilled title, text-less', async () => {
    const { getByRole, getByText } = await wrap(
      <TasksMutateDrawer open onOpenChange={vi.fn()} currentRow={MOCK_TASK} />
    )

    const title = getByRole('heading', {
      level: 2,
      name: /Update Task/i,
    })
    const titleInput = getByRole('textbox', { name: /Title/i })
    const statusSelect = getByRole('combobox')
    const labelRadio = getByRole('radio', { name: MOCK_TASK.label })
    const priorityRadio = getByRole('radio', { name: MOCK_TASK.priority })

    await expect.element(title).toBeInTheDocument()
    expect(getByText(/Update the task by/i).query()).toBeNull()
    await expect.element(titleInput).toHaveValue(MOCK_TASK.title)
    await expect
      .element(statusSelect)
      .toMatchTextContent(new RegExp(MOCK_TASK.status, 'i'))
    await expect.element(labelRadio).toBeChecked()
    await expect.element(priorityRadio).toBeChecked()
  })

  it('shows validation messages when submitting an empty form', async () => {
    const { getByRole, getByText } = await wrap(
      <TasksMutateDrawer open onOpenChange={vi.fn()} />
    )

    const saveButton = getByRole('button', { name: /Save changes/i })
    await userEvent.click(saveButton)

    // Title-only create (Lane D defaults): status/label/priority are
    // prefilled, so only the title error remains.
    await expect.element(getByText(/Title is required.$/i)).toBeInTheDocument()
    expect(getByText(/Please select a status.$/i).query()).toBeNull()
  })

  it('submits create form and closes the drawer', async () => {
    const onOpenChange = vi.fn()
    const { getByRole } = await wrap(
      <TasksMutateDrawer open onOpenChange={onOpenChange} />
    )

    const titleInput = getByRole('textbox', { name: /Title/i })
    await userEvent.fill(titleInput, 'New task title')

    const statusSelect = getByRole('combobox')
    await userEvent.click(statusSelect)
    await userEvent.click(getByRole('option', { name: /Todo/i }))

    await userEvent.click(getByRole('radio', { name: /^Bug$/i }))
    await userEvent.click(getByRole('radio', { name: /^Low$/i }))

    const saveButton = getByRole('button', { name: /Save changes/i })
    await userEvent.click(saveButton)

    expect(onOpenChange).toHaveBeenCalledOnce()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('creates with title only (defaults prefilled)', async () => {
    const onOpenChange = vi.fn()
    const { getByRole } = await wrap(
      <TasksMutateDrawer open onOpenChange={onOpenChange} />
    )
    await userEvent.fill(getByRole('textbox', { name: /Title/i }), 'Quick task')
    await userEvent.click(getByRole('button', { name: /Save changes/i }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('closes when Close is clicked', async () => {
    const onOpenChange = vi.fn()
    const { getByRole } = await wrap(
      <TasksMutateDrawer open onOpenChange={onOpenChange} />
    )

    const closeButtons = getByRole('dialog')
      .getByRole('button', {
        name: /Close/i,
      })
      .all()
    expect(closeButtons).toHaveLength(2)
    await userEvent.click(closeButtons[1])

    expect(onOpenChange).toHaveBeenCalledOnce()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('resets entered values when the sheet is closed and reopened', async () => {
    function Harness() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button type='button' onClick={() => setOpen(true)}>
            Reopen
          </button>
          <TasksMutateDrawer open={open} onOpenChange={setOpen} />
        </>
      )
    }

    const { getByRole } = await wrap(<Harness />)

    const titleInput = getByRole('textbox', { name: /Title/i })
    await userEvent.fill(titleInput, 'Draft title')
    await expect.element(titleInput).toHaveValue('Draft title')

    const statusSelect = getByRole('combobox')
    await userEvent.click(statusSelect)
    await userEvent.click(getByRole('option', { name: /Todo/i }))
    await expect.element(statusSelect).toMatchTextContent(/Todo/i)

    const labelRadio = getByRole('radio', { name: /^Documentation$/i })
    await userEvent.click(labelRadio)
    await expect.element(labelRadio).toBeChecked()

    const priorityRadio = getByRole('radio', { name: /^High$/i })
    await userEvent.click(priorityRadio)
    await expect.element(priorityRadio).toBeChecked()

    const closeButtons = getByRole('dialog')
      .getByRole('button', {
        name: /Close/i,
      })
      .all()
    await userEvent.click(closeButtons[0])

    // Dirty guard (Lane D): closing a draft asks before discarding.
    await userEvent.click(getByRole('button', { name: /Discard/i }))

    const reopenButton = getByRole('button', { name: /Reopen/i })
    await userEvent.click(reopenButton)

    await expect.element(titleInput).toHaveValue('')
    // Defaults restored on reset (status back to Todo).
    await expect.element(statusSelect).toMatchTextContent(/Todo/i)
    await expect.element(labelRadio).not.toBeChecked()
    await expect.element(priorityRadio).not.toBeChecked()
  })
})
