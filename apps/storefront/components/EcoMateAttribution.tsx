import { EcoMateLogo } from './EcoMateLogo';

interface Props {
  storeName: string
  /** "dark" = cream text on a dark footer field; "food" = black/55
   *  on the Food footer's light #F6F6F6 field (no Classic grey/blue
   *  skin). Default "light" is the Classic attribution, unchanged. */
  tone?: "light" | "dark" | "food"
}

export default function EcoMateAttribution({ storeName, tone = "light" }: Props) {
  const dark = tone === "dark";
  const food = tone === "food";
  const copyClass = dark ? "text-[#f4eee3]/60" : food ? "text-black/55" : "text-gray-500";
  const linkClass = dark ? "text-[#f4eee3]/60" : food ? "text-black/55" : "text-gray-400";
  return (
    <div className="flex flex-col items-center pb-[104px] md:pb-6 px-4 max-w-[360px] mx-auto">
      <p className={`text-[12px] font-normal text-center leading-relaxed ${copyClass}`}>
        &copy; {new Date().getFullYear()} {storeName}. All rights reserved.
      </p>

      <a
        href="https://ecomate.bd"
        target="_blank"
        rel="noopener noreferrer"
        className={`flex items-center justify-center no-underline hover:opacity-70 transition-opacity mt-[6px] ${linkClass}`}
      >
        {/*
          The EcoMate mark is the V2 Polished three-leaf mark
          (components/EcoMateLogo), in EcoMate blue — never the old
          two-petal `/icons/ecomate.svg` (backdated; replaced in
          public/icons with the same V2 mark so the file itself is
          no longer wrong anywhere).
        */}
        {/* Same exact mark geometry; Food only swaps the fill
            variant to black/55 so no Classic blue leaks in. */}
        <EcoMateLogo
          aria-hidden="true"
          className={`h-[14px] w-auto ${food ? "text-black/55" : "text-[#1446CB]"}`}
        />
        <span className={`text-[11px] font-medium leading-[1] ml-[6px] ${linkClass}`}>
          on EcoMate
        </span>
        <svg
          width="10"
          height="10"
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="ml-[4px] opacity-60"
        >
          <path d="M2 8L8 2M8 2H3.5M8 2V6.5" />
        </svg>
      </a>
    </div>
  )
}
