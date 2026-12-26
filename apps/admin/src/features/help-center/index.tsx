import { useMemo, useState } from 'react'
import { Link } from '@tanstack/react-router'
import {
  ArrowLeft,
  ChevronRight,
  ExternalLink,
  Lightbulb,
  PlayCircle,
  Search,
  X,
} from 'lucide-react'
import { useAdminLanguage } from '@/lib/language'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { PageInfo } from '@/components/page-info'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import {
  HELP_CATEGORIES,
  HELP_TOPICS,
  getVideoEmbedUrl,
  searchHelpTopics,
  topicsInCategory,
  type HelpLang,
  type HelpTopic,
} from './help-content'
import { HelpIcon } from './help-icons'
import { ShopifyConnectTutorial } from './shopify-connect-tutorial'

export { HELP_CATEGORIES, HELP_TOPICS } from './help-content'
export type { HelpCategory, HelpTopic } from './help-content'

const UI = {
  title: { en: 'Help & Tutorial', bn: 'হেল্প ও টিউটোরিয়াল' },
  info: {
    en: 'Short guides for every screen. Search in English or Bangla.',
    bn: 'প্রতিটা স্ক্রিনের ছোট গাইড। বাংলা বা ইংরেজিতে খুঁজুন।',
  },
  search: {
    en: 'Search help… e.g. coupon, dispatch, কুরিয়ার',
    bn: 'হেল্প খুঁজুন… যেমন কুপন, ডিসপ্যাচ, coupon',
  },
  all: { en: 'All topics', bn: 'সব টপিক' },
  topics: { en: 'topics', bn: 'টপিক' },
  results: { en: 'results', bn: 'ফলাফল' },
  noResults: {
    en: 'Nothing found. Try another word.',
    bn: 'কিছু পাওয়া যায়নি। অন্য শব্দ দিয়ে দেখুন।',
  },
  clear: { en: 'Clear search', bn: 'খোঁজা মুছুন' },
  back: { en: 'All help', bn: 'সব হেল্প' },
  open: { en: 'Open screen', bn: 'স্ক্রিন খুলুন' },
  steps: { en: 'Steps', bn: 'ধাপ' },
  tip: { en: 'Tip', bn: 'টিপস' },
  related: { en: 'Related topics', bn: 'সম্পর্কিত টপিক' },
  fullGuide: { en: 'Full guide', bn: 'পুরো গাইড' },
  video: { en: 'Watch', bn: 'ভিডিও দেখুন' },
} as const

const BN_DIGITS = '০১২৩৪৫৬৭৮৯'
function num(n: number, lang: HelpLang): string {
  return lang === 'bn'
    ? String(n).replace(/\d/g, (d) => BN_DIGITS[Number(d)])
    : String(n)
}

function initialTopicId(): string | null {
  try {
    const id = new URLSearchParams(window.location.search).get('topic')
    return id && HELP_TOPICS.some((t) => t.id === id) ? id : null
  } catch {
    return null
  }
}

function syncTopicUrl(id: string | null) {
  try {
    const url = new URL(window.location.href)
    if (id) url.searchParams.set('topic', id)
    else url.searchParams.delete('topic')
    window.history.replaceState(null, '', url)
  } catch {
    /* URL sync is a nicety — never break the page for it. */
  }
}

/**
 * Per-topic video slot. Renders ONLY when the topic has a videoUrl
 * (absent = hidden, no fake player). YouTube URLs embed; direct
 * .mp4/.webm URLs play in a native <video>. How to add one:
 * see the header comment in help-content.ts.
 */
export function TopicVideo({
  topic,
  lang,
}: {
  topic: HelpTopic
  lang: HelpLang
}) {
  if (!topic.videoUrl) return null
  const embed = getVideoEmbedUrl(topic.videoUrl)
  return (
    <section aria-label={UI.video[lang]} className='space-y-2'>
      <h3 className='flex items-center gap-1.5 text-sm font-semibold'>
        <PlayCircle className='h-4 w-4 text-primary' aria-hidden />
        {UI.video[lang]}
      </h3>
      <div className='overflow-hidden rounded-[6px] border bg-black'>
        {embed ? (
          <iframe
            src={embed}
            title={topic.title[lang]}
            className='aspect-video w-full'
            allow='accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture'
            allowFullScreen
          />
        ) : (
          <video
            src={topic.videoUrl}
            controls
            className='aspect-video w-full'
          />
        )}
      </div>
    </section>
  )
}

function TopicCard({
  topic,
  lang,
  onOpen,
}: {
  topic: HelpTopic
  lang: HelpLang
  onOpen: (id: string) => void
}) {
  const category = HELP_CATEGORIES.find((c) => c.id === topic.categoryId)
  return (
    <button
      type='button'
      onClick={() => onOpen(topic.id)}
      className='group flex w-full items-start gap-3 rounded-[4px] border bg-card p-3.5 text-left shadow-xs transition-[background-color,border-color,transform] duration-150 ease-out hover:border-primary/50 hover:bg-accent/40 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
    >
      <span className='flex h-9 w-9 shrink-0 items-center justify-center rounded-[4px] bg-primary/10 text-primary'>
        <HelpIcon name={topic.icon} className='h-4.5 w-4.5' />
      </span>
      <span className='min-w-0 flex-1'>
        <span className='block truncate text-sm font-semibold'>
          {topic.title[lang]}
        </span>
        <span className='mt-0.5 line-clamp-2 block text-[13px] leading-snug text-muted-foreground'>
          {topic.summary[lang]}
        </span>
        {category && (
          <span className='mt-1.5 block text-[11px] font-medium tracking-wide text-muted-foreground/80 uppercase'>
            {category.title[lang]}
          </span>
        )}
      </span>
      <ChevronRight
        className='mt-1 h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5'
        aria-hidden
      />
    </button>
  )
}

function TopicDetail({
  topic,
  lang,
  onBack,
  onOpen,
}: {
  topic: HelpTopic
  lang: HelpLang
  onBack: () => void
  onOpen: (id: string) => void
}) {
  const category = HELP_CATEGORIES.find((c) => c.id === topic.categoryId)
  const related = topicsInCategory(topic.categoryId)
    .filter((t) => t.id !== topic.id)
    .slice(0, 4)

  return (
    <div className='mx-auto w-full max-w-3xl space-y-4'>
      <Button
        variant='ghost'
        size='sm'
        onClick={onBack}
        className='-ml-2 rounded-[4px]'
      >
        <ArrowLeft className='h-4 w-4' aria-hidden />
        {UI.back[lang]}
      </Button>

      <Card className='rounded-[6px] py-0'>
        <CardContent className='space-y-5 px-4 py-5 sm:px-6'>
          <div className='flex items-start gap-3'>
            <span className='flex h-11 w-11 shrink-0 items-center justify-center rounded-[6px] bg-primary/10 text-primary'>
              <HelpIcon name={topic.icon} className='h-5 w-5' />
            </span>
            <div className='min-w-0 flex-1'>
              {category && (
                <p className='text-[11px] font-medium tracking-wide text-muted-foreground uppercase'>
                  {category.title[lang]}
                </p>
              )}
              <h2 className='text-lg leading-tight font-semibold'>
                {topic.title[lang]}
              </h2>
              <p className='mt-1 text-sm text-muted-foreground'>
                {topic.summary[lang]}
              </p>
            </div>
            <Button asChild size='sm' className='shrink-0 rounded-[4px]'>
              <Link to={topic.route as never}>
                {UI.open[lang]}
                <ExternalLink className='h-3.5 w-3.5' aria-hidden />
              </Link>
            </Button>
          </div>

          <TopicVideo topic={topic} lang={lang} />

          <section aria-label={UI.steps[lang]} className='space-y-2.5'>
            <ol className='space-y-2.5'>
              {topic.steps[lang].map((step, i) => (
                <li key={i} className='flex items-start gap-3'>
                  <span
                    aria-hidden
                    className='flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground'
                  >
                    {num(i + 1, lang)}
                  </span>
                  <span className='pt-0.5 text-sm leading-relaxed'>{step}</span>
                </li>
              ))}
            </ol>
          </section>

          {topic.tip && (
            <p className='flex items-start gap-2 rounded-[4px] border border-primary/20 bg-primary/5 p-3 text-sm leading-relaxed'>
              <Lightbulb
                className='mt-0.5 h-4 w-4 shrink-0 text-primary'
                aria-hidden
              />
              <span>
                <span className='font-semibold'>{UI.tip[lang]}: </span>
                {topic.tip[lang]}
              </span>
            </p>
          )}

          {/* The original long-form Shopify tutorial, kept whole. It is
              English-only, so in Bangla mode the BN steps above stand
              alone — never mixed languages on one surface. */}
          {topic.id === 'shopify-connect' && lang === 'en' && (
            <section
              aria-label={UI.fullGuide.en}
              className='space-y-3 border-t pt-5'
            >
              <h3 className='text-base font-semibold'>{UI.fullGuide.en}</h3>
              <ShopifyConnectTutorial />
            </section>
          )}
        </CardContent>
      </Card>

      {related.length > 0 && (
        <section aria-label={UI.related[lang]} className='space-y-2'>
          <h3 className='text-sm font-semibold'>{UI.related[lang]}</h3>
          <div className='grid gap-2 sm:grid-cols-2'>
            {related.map((t) => (
              <TopicCard key={t.id} topic={t} lang={lang} onOpen={onOpen} />
            ))}
          </div>
        </section>
      )}
    </div>
  )
}

export function HelpCenterPage() {
  // This page localizes itself from help-content.ts (both languages are
  // authored), so it opts out of the DOM translation layer — that layer
  // would half-translate English UI terms inside Bangla steps.
  const lang: HelpLang = useAdminLanguage().language === 'bn' ? 'bn' : 'en'
  const [query, setQuery] = useState('')
  const [categoryId, setCategoryId] = useState<string | null>(null)
  const [topicId, setTopicId] = useState<string | null>(initialTopicId)

  const searching = query.trim().length > 0
  const visible = useMemo(() => {
    const found = searchHelpTopics(query)
    return categoryId ? found.filter((t) => t.categoryId === categoryId) : found
  }, [query, categoryId])

  const topic = topicId ? HELP_TOPICS.find((t) => t.id === topicId) : undefined

  const openTopic = (id: string) => {
    setTopicId(id)
    syncTopicUrl(id)
    window.scrollTo({ top: 0 })
  }
  const closeTopic = () => {
    setTopicId(null)
    syncTopicUrl(null)
  }

  return (
    <>
      <Header fixed>
        <h1
          data-no-translate
          className='flex items-center gap-1.5 font-semibold'
        >
          {UI.title[lang]}
          <PageInfo text={UI.info.en} textBn={UI.info.bn} />
        </h1>
        <div className='ml-auto flex items-center gap-2'>
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        <div data-no-translate className='space-y-4'>
          {topic ? (
            <TopicDetail
              topic={topic}
              lang={lang}
              onBack={closeTopic}
              onOpen={openTopic}
            />
          ) : (
            <>
              <div className='relative mx-auto w-full max-w-2xl'>
                <Search
                  className='pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground'
                  aria-hidden
                />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={UI.search[lang]}
                  aria-label={UI.search[lang]}
                  className='h-11 rounded-[6px] pr-10 pl-9 text-base shadow-xs'
                />
                {searching && (
                  <button
                    type='button'
                    onClick={() => setQuery('')}
                    aria-label={UI.clear[lang]}
                    className='absolute top-1/2 right-2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-[4px] text-muted-foreground hover:bg-muted hover:text-foreground'
                  >
                    <X className='h-4 w-4' aria-hidden />
                  </button>
                )}
              </div>

              <div className='grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6'>
                <button
                  type='button'
                  onClick={() => setCategoryId(null)}
                  aria-pressed={categoryId === null}
                  className={cn(
                    'flex flex-col items-start gap-1 rounded-[4px] border bg-card p-3 text-left shadow-xs transition-[background-color,border-color,transform] duration-150 ease-out hover:border-primary/50 active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none motion-reduce:active:scale-100',
                    categoryId === null && 'border-primary bg-primary/5'
                  )}
                >
                  <span className='flex w-full items-center justify-between'>
                    <HelpIcon
                      name='ListTodo'
                      className='h-4.5 w-4.5 text-primary'
                    />
                    <Badge
                      variant='secondary'
                      className='rounded-[4px] tabular-nums'
                    >
                      {num(HELP_TOPICS.length, lang)}
                    </Badge>
                  </span>
                  <span className='text-[13px] leading-tight font-semibold'>
                    {UI.all[lang]}
                  </span>
                  <span className='text-[11px] leading-tight text-muted-foreground'>
                    {num(HELP_TOPICS.length, lang)} {UI.topics[lang]}
                  </span>
                </button>
                {HELP_CATEGORIES.map((c) => {
                  const count = topicsInCategory(c.id).length
                  const active = categoryId === c.id
                  return (
                    <button
                      key={c.id}
                      type='button'
                      onClick={() => setCategoryId(active ? null : c.id)}
                      aria-pressed={active}
                      className={cn(
                        'flex flex-col items-start gap-1 rounded-[4px] border bg-card p-3 text-left shadow-xs transition-[background-color,border-color,transform] duration-150 ease-out hover:border-primary/50 active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none motion-reduce:active:scale-100',
                        active && 'border-primary bg-primary/5'
                      )}
                    >
                      <span className='flex w-full items-center justify-between'>
                        <HelpIcon
                          name={c.icon}
                          className='h-4.5 w-4.5 text-primary'
                        />
                        <Badge
                          variant='secondary'
                          className='rounded-[4px] tabular-nums'
                        >
                          {num(count, lang)}
                        </Badge>
                      </span>
                      <span className='text-[13px] leading-tight font-semibold'>
                        {c.title[lang]}
                      </span>
                      <span className='text-[11px] leading-tight text-muted-foreground'>
                        {c.summary[lang]}
                      </span>
                    </button>
                  )
                })}
              </div>

              <p className='text-xs text-muted-foreground' role='status'>
                {num(visible.length, lang)}{' '}
                {searching ? UI.results[lang] : UI.topics[lang]}
              </p>

              {visible.length === 0 ? (
                <Card className='rounded-[6px] py-0'>
                  <CardContent className='px-4 py-10 text-center text-sm text-muted-foreground'>
                    {UI.noResults[lang]}
                  </CardContent>
                </Card>
              ) : (
                <div className='grid gap-2 sm:grid-cols-2 xl:grid-cols-3'>
                  {visible.map((t) => (
                    <TopicCard
                      key={t.id}
                      topic={t}
                      lang={lang}
                      onOpen={openTopic}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </Main>
    </>
  )
}
