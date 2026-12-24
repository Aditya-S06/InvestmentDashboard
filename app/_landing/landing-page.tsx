import Image from 'next/image';
import Link from 'next/link';
import {
  Activity, ArrowDown, ArrowUpRight, ChartCandlestick, CodeXml, Files, LockKeyhole,
  NotebookPen, Radar, SquarePlay, WalletCards,
} from 'lucide-react';
import styles from './landing.module.css';

const features = [
  {
    icon: Radar,
    title: 'Market watchlist',
    body: 'Group stocks by theme and compare daily moves, sentiment, and risk alongside the S&P 500, volatility, and Treasury yields.',
  },
  {
    icon: ChartCandlestick,
    title: 'Technical analysis',
    body: 'Open a stock’s price history and check whether momentum indicators like RSI and MACD support a move.',
  },
  {
    icon: Files,
    title: 'AI Insights & Trading Desk',
    body: 'Ask Insights about stocks on a watchlist or use the Trading Desk to combine price action, fundamentals, and news in a research brief.',
  },
  {
    icon: SquarePlay,
    title: 'Video research',
    body: 'Turn transcripts from tracked YouTube channels into searchable summaries and compare commentary across videos.',
  },
  {
    icon: WalletCards,
    title: 'Paper trading',
    body: 'Test a trade plan with simulated orders, inspect individual fills, and track open positions without risking capital.',
  },
  {
    icon: NotebookPen,
    title: 'Trade journal',
    body: 'Record the original thesis, compare it with the outcome, and review which trades followed the plan.',
  },
];

function Capture({ name, alt, width, height }: {
  name: string;
  alt: string;
  width: number;
  height: number;
}) {
  const src = `/landing/${name}.png`;
  return (
    <a href={src} aria-label={`Open full-size screenshot of ${alt}`}>
      <Image src={src} width={width} height={height} alt={alt} unoptimized />
    </a>
  );
}

export function LandingPage() {
  const signIn = <Link href="/login" className={styles.signIn}>Sign in <ArrowUpRight size={16} /></Link>;

  return (
    <div className={styles.page} id="overview">
      <header className={styles.header}>
        <div className={styles.container}>
          <a className={styles.brand} href="#overview">
            <Activity size={28} strokeWidth={2.4} aria-hidden="true" />
            Market Intel
          </a>
          {signIn}
          <nav aria-label="Project">
            <a href="#features">Features</a>
            <a href="#architecture">Architecture</a>
            <a href="#access">Data access</a>
          </nav>
          {signIn}
        </div>
      </header>
      <main className={styles.container}>
        <section className={styles.hero} aria-labelledby="intro">
          <p className={styles.label}>Self-hosted research desk</p>
          <h1 id="intro">Market research, <span>from watchlist to review.</span></h1>
          <p className={styles.summary}>
            I built Market Intel to investigate why a stock moved, test an idea with a paper trade,
            and revisit my reasoning once I know the outcome.
          </p>
          <div className={styles.actions}>
            <a className={styles.primary} href="#features">Explore features <ArrowDown size={17} /></a>
            <a className={styles.secondary} href="https://github.com/Aditya-S06/InvestmentDashboard">
              <CodeXml size={18} aria-hidden="true" />
              View on GitHub
            </a>
          </div>
        </section>

        <section id="features" className={styles.section}>
          <p className={styles.label}>Features</p>
          <h2>Inside Market Intel</h2>
          <div className={styles.features}>
            {features.map(({ icon: Icon, title, body }) => (
              <article key={title}>
                <Icon size={26} strokeWidth={1.6} aria-hidden="true" />
                <h3>{title}</h3>
                <p>{body}</p>
              </article>
            ))}
          </div>
        </section>

        <section id="architecture" className={styles.section}>
          <p className={styles.label}>Architecture</p>
          <h2>How the analysis works</h2>
          <p className={styles.intro}>
            The React dashboard and AI Insights use the same Python calculations.
            These screenshots show how the app turns price history into a signal and how
            the chat can explain it.
          </p>

          <div className={styles.example}>
            <div>
              <h3>Why NVDA showed a neutral signal</h3>
              <p>
                Opening NVDA on my watchlist sends a request to Next.js. Python loads a year
                of daily prices through yfinance and compares average gains and losses over
                14 sessions to calculate the relative strength index (RSI).
              </p>
              <p>
                In this snapshot, NVDA’s RSI was <strong>51.1</strong>. The equity rule stays
                neutral from 35 through 65, so the result follows directly from the calculation.
              </p>
            </div>
            <figure>
              <div className={styles.pair}>
                <Capture name="watchlist" width={220} height={272}
                  alt="the semiconductor watchlist with NVIDIA listed under NVDA" />
                <Capture name="nvda-signal" width={349} height={236}
                  alt="NVDA’s neutral mean reversion signal based on 251 daily bars" />
              </div>
              <figcaption>Watchlist and NVDA strategy signal</figcaption>
            </figure>
          </div>

          <div className={styles.example}>
            <div>
              <h3>Measuring the downside</h3>
              <p>
                A neutral signal can coexist with large swings. NVDA’s worst decline from a
                prior peak was <strong>47.5%</strong> over the same period. Python tracks the
                running peak and measures each subsequent drop to find that maximum drawdown.
              </p>
              <details>
                <summary>See the calculations</summary>
                <p>
                  <code>compute_technical_indicators</code> subtracts the 26-day exponential
                  moving average from the 12-day average, then subtracts the result’s 9-day
                  exponential average to get the MACD histogram.
                </p>
                <p>
                  <code>compute_risk_metrics</code> multiplies the standard deviation of daily
                  returns by √252 to annualize volatility. The fifth percentile of daily returns
                  gives the historical 95% value at risk shown here.
                </p>
              </details>
            </div>
            <figure>
              <Capture name="nvda-quant" width={716} height={236}
                alt="NVDA’s Quant & Risk Snapshot showing RSI 51.1, annualized volatility 53.5%, and maximum drawdown −47.5%" />
              <figcaption>NVDA · Quant &amp; Risk Snapshot</figcaption>
            </figure>
          </div>

          <div className={styles.example}>
            <div>
              <h3>How AI Insights uses the app</h3>
              <p>
                When I ask about my watchlist, Insights can retrieve my saved stocks by sector.
                For any ticker, it can run the same Python analysis as the dashboard. The
                language model uses the returned numbers to explain how the signals fit together.
              </p>
              <details>
                <summary>See how the tools connect</summary>
                <p>
                  The TypeScript chat service calls <code>get_user_watchlist</code> to read
                  the signed-in user’s list through Prisma and PostgreSQL. The{' '}
                  <code>get_ticker_fundamentals</code> tool runs the same <code>full</code> command
                  in <code>market_data.py</code> as the stock detail view. The service returns
                  the results to the model as structured data.
                </p>
              </details>
            </div>
            <figure>
              <Capture name="insights-momentum" width={802} height={146}
                alt="an AI Insights response comparing a price increase in MNTS with a declining MACD histogram" />
              <figcaption>AI Insights · A separate MNTS example compares rising price with fading momentum.</figcaption>
            </figure>
          </div>
        </section>

        <section id="access" className={styles.access}>
          <LockKeyhole size={22} aria-hidden="true" />
          <div>
            <h2>Data access</h2>
            <p>
              I use this dashboard for personal research. My market data licenses don’t allow me to
              share access to the live workspace or its data feeds. Running a separate instance
              requires your own market data licenses and API credentials.
            </p>
          </div>
        </section>
      </main>
      <footer className={styles.container}>
        <a href="#overview">Market Intel ↑</a>
        <Link href="/privacy">Privacy</Link>
        <Link href="/terms">Terms</Link>
      </footer>
    </div>
  );
}
