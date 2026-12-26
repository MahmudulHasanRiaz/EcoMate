import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Download, Upload } from 'lucide-react'
import { apiClient } from '@/lib/api-client'
import { downloadCsv, toCsv } from '@/lib/csv'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

export interface CustomerImportReport {
  summary: { total: number; created: number; skipped: number; failed: number }
  errors: { row: number; message: string }[]
}

/** Template the import accepts (also the export shape). */
export function customerImportTemplateCsv(): string {
  return toCsv(
    ['Name', 'Phone', 'Email'],
    [['Rahim Uddin', '01712345678', 'rahim@example.com']],
  )
}

/**
 * Customer CSV import: upload → server validates, dedupes by
 * phone/email and reports created/skipped/errors. Re-importing
 * the same file creates nothing twice.
 */
export function CustomerImportDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const queryClient = useQueryClient()
  const fileRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState<CustomerImportReport | null>(null)

  const reset = () => {
    setFile(null)
    setReport(null)
    if (fileRef.current) fileRef.current.value = ''
  }

  const runImport = async () => {
    if (!file || busy) return
    setBusy(true)
    setReport(null)
    try {
      const form = new FormData()
      form.append('file', file)
      const response = await apiClient.post<CustomerImportReport>(
        '/import/customers',
        form,
        { timeout: 0 },
      )
      setReport(response.data)
      queryClient.invalidateQueries({ queryKey: ['customers'] })
      const { created, skipped, failed } = response.data.summary
      toast.success(
        `Import done — ${created} created, ${skipped} skipped${failed ? `, ${failed} failed` : ''}`,
      )
    } catch (error) {
      const message =
        (error as { response?: { data?: { message?: string } } })?.response
          ?.data?.message || 'Import failed'
      toast.error(message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset()
        onOpenChange(next)
      }}
    >
      <DialogContent className='max-w-md rounded-[6px]'>
        <DialogHeader>
          <DialogTitle>Import customers</DialogTitle>
        </DialogHeader>

        <div className='space-y-3'>
          <div className='flex items-center gap-2'>
            <input
              ref={fileRef}
              type='file'
              accept='.csv,text/csv'
              aria-label='Customer CSV file'
              className='min-w-0 flex-1 text-xs file:me-2 file:h-8 file:rounded-[4px] file:border file:border-border file:bg-background file:px-3 file:text-xs file:font-medium'
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null)
                setReport(null)
              }}
            />
            <Button
              variant='ghost'
              size='sm'
              className='h-8 shrink-0 text-xs'
              onClick={() =>
                downloadCsv('customers-template.csv', customerImportTemplateCsv())
              }
            >
              <Download className='me-1 h-3.5 w-3.5' aria-hidden /> Template
            </Button>
          </div>

          {report && (
            <div className='space-y-2 rounded-[4px] border border-border/60 bg-muted/30 px-3 py-2'>
              <p className='text-xs tabular-nums'>
                <span className='font-semibold'>{report.summary.created}</span> created
                {' · '}
                <span className='font-semibold'>{report.summary.skipped}</span> skipped
                {' · '}
                <span className='font-semibold'>{report.summary.failed}</span> failed
                {' · '}
                {report.summary.total} rows
              </p>
              {report.errors.length > 0 && (
                <ul className='max-h-40 space-y-0.5 overflow-y-auto text-xs text-destructive'>
                  {report.errors.map((e) => (
                    <li key={`${e.row}-${e.message}`}>
                      Row {e.row}: {e.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            variant='outline'
            size='sm'
            onClick={() => onOpenChange(false)}
            disabled={busy}
          >
            Close
          </Button>
          <Button size='sm' onClick={runImport} disabled={!file || busy}>
            <Upload className='me-1 h-4 w-4' aria-hidden />
            {busy ? 'Importing…' : 'Import'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
