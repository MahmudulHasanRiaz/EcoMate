import { useAdminLanguage } from '@/lib/language'

export function BulkSteadfastDefaultWarning({
  courier,
  setCount,
}: {
  courier: string
  setCount: number
}) {
  const bn = useAdminLanguage().language === 'bn'
  // Bulk resolves per order: channel-assigned account, else the
  // default. Note it when >1 sets exist so staff know routing is
  // automatic, not one-account-for-all.
  if (courier !== 'steadfast' || setCount <= 1) return null
  return (
    <p
      role='note'
      className='basis-full w-full text-center text-[11px] text-amber-600 dark:text-amber-400'
    >
      {bn
        ? 'বাল্কে প্রতিটা অর্ডার তার চ্যানেলের অ্যাকাউন্টে যাবে, না থাকলে ডিফল্টে'
        : 'Bulk: each order books with its channel account, else the default'}
    </p>
  )
}
