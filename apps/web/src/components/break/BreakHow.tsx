import { Rise } from '@/components/proof/Rise.tsx'

/** How the page can run a real vault with nothing sent, in three short paragraphs. */
export function BreakHow() {
  return (
    <Rise className="proof-part" labelledBy="break-how">
      <h2 className="proof-h2" id="break-how">
        How this works
      </h2>
      <div className="break-how">
        <p>
          A simulation asks the chain&rsquo;s public node to run a transaction as if it were sent, on the chain as it is now, and report what would happen. Nothing is signed by a wallet,
          nothing is sent, and no fee is paid.
        </p>
        <p>
          A real gift can only be opened with the key in its link, and that key belongs to whoever has the link. So for each opening this page makes a throwaway key and, inside the
          simulation only, puts it where the gift&rsquo;s key is kept. The take-back and hand-back tries use no such stand-in: they are sent from a stranger&rsquo;s wallet, or
          signed by a wrong key, exactly as an attacker would. The vault&rsquo;s code, the gift, the stock token and its sanctions list are all real.
        </p>
        <p>The block number on each result is where it ran, so anyone can check it.</p>
        <p>
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- A plain anchor on purpose, as in SiteNav and SiteFooter: every page link on this site is a full page load. */}
          <a href="/docs/security">More on how Moi keeps gifts safe</a>
        </p>
      </div>
    </Rise>
  )
}
