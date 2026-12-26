import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  BadgeCheck,
  BookOpen,
  Building,
  CalendarClock,
  ChartColumn,
  CircleDollarSign,
  ClipboardList,
  Clock,
  CreditCard,
  Eye,
  Filter,
  Fingerprint,
  FlaskConical,
  Gauge,
  Globe,
  HelpCircle,
  History,
  Images,
  KeyRound,
  Layers,
  LayoutDashboard,
  LayoutTemplate,
  Lightbulb,
  ListChecks,
  Mail,
  MessageSquare,
  MessagesSquare,
  Network,
  Newspaper,
  Palette,
  Play,
  Plus,
  Puzzle,
  Receipt,
  RefreshCw,
  Rocket,
  Scale,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Tags,
  TicketPercent,
  TriangleAlert,
  UserPlus,
  Users,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useLanguage } from '../lib/i18n';
import { PageHeader } from '../components/ui';
import {
  HELP_CATEGORIES,
  HELP_TOPICS,
  getHelpCategory,
  getHelpTopic,
  searchHelpTopics,
  youtubeEmbedUrl,
  type HelpTopic,
} from './help/help-content';
import './help/help.css';

/** lucide icon name (help-content) -> component. Unknown names fall
 *  back to HelpCircle so a content typo never crashes the page. */
const ICONS: Record<string, LucideIcon> = {
  BadgeCheck, BookOpen, Building, CalendarClock, ChartColumn,
  CircleDollarSign, ClipboardList, Clock, CreditCard, Eye, Filter,
  Fingerprint, FlaskConical, Gauge, Globe, HelpCircle, History,
  Images, KeyRound, Layers, LayoutDashboard, LayoutTemplate,
  ListChecks, Mail, MessageSquare, MessagesSquare, Network,
  Newspaper, Palette, Plus, Puzzle, Receipt, RefreshCw, Rocket,
  Scale, ScrollText, Settings, ShieldCheck, SlidersHorizontal, Tags,
  TicketPercent, TriangleAlert, UserPlus, Users, Wrench,
};

function HelpIcon({ name, size = 16 }: { name: string; size?: number }) {
  const Icon = ICONS[name] ?? HelpCircle;
  return <Icon size={size} strokeWidth={2} aria-hidden="true" />;
}

const UI = {
  title: { en: 'Help & tutorials', bn: 'হেল্প ও টিউটোরিয়াল' },
  searchPlaceholder: {
    en: 'Search help — try “coupon”, “domain”, “trial”…',
    bn: 'হেল্প খুঁজুন — যেমন “কুপন”, “ডোমেইন”, “ট্রায়াল”…',
  },
  searchLabel: { en: 'Search help topics', bn: 'হেল্প টপিক খুঁজুন' },
  clearSearch: { en: 'Clear search', bn: 'সার্চ মুছুন' },
  all: { en: 'All', bn: 'সব' },
  topics: { en: 'topics', bn: 'টি টপিক' },
  open: { en: 'Open', bn: 'খুলুন' },
  related: { en: 'Related', bn: 'সম্পর্কিত' },
  video: { en: 'Video tutorial', bn: 'ভিডিও টিউটোরিয়াল' },
  noResults: { en: 'No help topic matches that search.', bn: 'এই সার্চে কোনো হেল্প টপিক মেলেনি।' },
  showAll: { en: 'Show all topics', bn: 'সব টপিক দেখান' },
  pickTopic: { en: 'Pick a topic to see its steps.', bn: 'ধাপ দেখতে একটি টপিক বেছে নিন।' },
} as const;

function initialTopicId(): string | null {
  try {
    const id = new URLSearchParams(window.location.search).get('topic');
    return getHelpTopic(id) ? id : null;
  } catch {
    return null;
  }
}

export function HelpPage() {
  const { lang } = useLanguage();
  const [query, setQuery] = useState('');
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialTopicId);

  const visible = useMemo(() => {
    const found = searchHelpTopics(query);
    return categoryId ? found.filter((topic) => topic.categoryId === categoryId) : found;
  }, [query, categoryId]);

  const selected: HelpTopic | undefined =
    getHelpTopic(selectedId) ?? visible[0] ?? HELP_TOPICS[0];
  const selectedCategory = selected ? getHelpCategory(selected.categoryId) : undefined;
  const related = selected
    ? HELP_TOPICS.filter(
        (topic) => topic.categoryId === selected.categoryId && topic.id !== selected.id,
      )
    : [];
  const embedUrl = selected?.videoUrl ? youtubeEmbedUrl(selected.videoUrl) : null;

  const selectTopic = (topic: HelpTopic) => {
    setSelectedId(topic.id);
    // URL sync without a router search-schema change (queue-safe):
    // /help?topic=<id> is shareable and restored on load.
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('topic', topic.id);
      window.history.replaceState(null, '', url);
    } catch {
      /* non-browser context */
    }
  };

  const countFor = (id: string) =>
    HELP_TOPICS.filter((topic) => topic.categoryId === id).length;

  // data-no-translate: help content is natively BN/EN per `lang`, so the
  // DOM translation layer (lib/i18n.tsx) must never rewrite it.
  return (
    <div data-no-translate>
      <PageHeader
        title={UI.title[lang]}
        actions={
          <span className="badge badge--accent">
            {HELP_TOPICS.length} {UI.topics[lang]}
          </span>
        }
      />

      <div className="help-search">
        <Search size={16} strokeWidth={2} aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={UI.searchPlaceholder[lang]}
          aria-label={UI.searchLabel[lang]}
        />
        {query ? (
          <button
            type="button"
            className="help-search-clear"
            aria-label={UI.clearSearch[lang]}
            onClick={() => setQuery('')}
          >
            <X size={15} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="help-cats" role="group" aria-label={UI.title[lang]}>
        <button
          type="button"
          className="help-cat"
          data-active={categoryId === null}
          onClick={() => setCategoryId(null)}
        >
          <HelpCircle size={15} strokeWidth={2} aria-hidden="true" />
          {UI.all[lang]}
          <span className="help-cat-count">{HELP_TOPICS.length}</span>
        </button>
        {HELP_CATEGORIES.map((category) => (
          <button
            key={category.id}
            type="button"
            className="help-cat"
            data-active={categoryId === category.id}
            onClick={() =>
              setCategoryId(categoryId === category.id ? null : category.id)
            }
          >
            <HelpIcon name={category.icon} size={15} />
            {category.title[lang]}
            <span className="help-cat-count">{countFor(category.id)}</span>
          </button>
        ))}
      </div>

      {visible.length === 0 ? (
        <div className="help-empty">
          <p>{UI.noResults[lang]}</p>
          <button
            type="button"
            className="button button--ghost button--sm"
            onClick={() => {
              setQuery('');
              setCategoryId(null);
            }}
          >
            {UI.showAll[lang]}
          </button>
        </div>
      ) : (
        <div className="help-layout">
          <div className="help-list">
            {HELP_CATEGORIES.map((category) => {
              const inCategory = visible.filter(
                (topic) => topic.categoryId === category.id,
              );
              if (inCategory.length === 0) return null;
              return (
                <div key={category.id}>
                  <p className="help-list-group">{category.title[lang]}</p>
                  <div className="help-list">
                    {inCategory.map((topic) => (
                      <button
                        key={topic.id}
                        type="button"
                        className="help-topic"
                        data-active={selected?.id === topic.id}
                        aria-current={selected?.id === topic.id ? 'true' : undefined}
                        onClick={() => selectTopic(topic)}
                      >
                        <span className="help-topic-icon">
                          <HelpIcon name={topic.icon} size={16} />
                        </span>
                        <span className="help-topic-body">
                          <span className="help-topic-title">{topic.title[lang]}</span>
                          <span className="help-topic-summary">{topic.summary[lang]}</span>
                        </span>
                        {topic.videoUrl ? (
                          <Play
                            size={15}
                            strokeWidth={2}
                            aria-hidden="true"
                            className="help-topic-video"
                          />
                        ) : null}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>

          {selected ? (
            <article className="help-detail" aria-live="polite">
              <div className="help-detail-head">
                <span className="help-detail-icon">
                  <HelpIcon name={selected.icon} size={20} />
                </span>
                <div>
                  <p className="help-detail-cat">{selectedCategory?.title[lang]}</p>
                  <h2>{selected.title[lang]}</h2>
                  <p className="help-detail-summary">{selected.summary[lang]}</p>
                </div>
              </div>

              <div className="help-detail-actions">
                <Link
                  to={selected.route as never}
                  className="button button--accent button--sm"
                >
                  {UI.open[lang]}: {selectedCategory?.title[lang]}
                  <ArrowUpRight size={15} strokeWidth={2} aria-hidden="true" />
                </Link>
              </div>

              {selected.videoUrl ? (
                <div className="help-video">
                  {embedUrl ? (
                    <iframe
                      src={embedUrl}
                      title={`${UI.video[lang]}: ${selected.title[lang]}`}
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                      allowFullScreen
                      loading="lazy"
                    />
                  ) : (
                    <video src={selected.videoUrl} controls preload="metadata" />
                  )}
                </div>
              ) : null}

              <ol className="help-steps">
                {selected.steps[lang].map((step, index) => (
                  <li key={index}>
                    <span className="help-step-num" aria-hidden="true">
                      {index + 1}
                    </span>
                    <span className="help-step-text">{step}</span>
                  </li>
                ))}
              </ol>

              {selected.tip ? (
                <p className="help-tip">
                  <Lightbulb size={16} strokeWidth={2} aria-hidden="true" />
                  <span>{selected.tip[lang]}</span>
                </p>
              ) : null}

              {related.length > 0 ? (
                <div className="help-related">
                  <h3>{UI.related[lang]}</h3>
                  <div className="help-related-row">
                    {related.map((topic) => (
                      <button
                        key={topic.id}
                        type="button"
                        className="help-related-chip"
                        onClick={() => selectTopic(topic)}
                      >
                        <HelpIcon name={topic.icon} size={14} />
                        {topic.title[lang]}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </article>
          ) : (
            <div className="help-empty">
              <p>{UI.pickTopic[lang]}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
