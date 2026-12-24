#!/usr/bin/env python3
import sys
import json
import math
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

try:
    import numpy as np
    import pandas as pd
    import yfinance as yf
except ImportError:
    print(json.dumps({"error": "required market data dependencies not installed"}))
    sys.exit(1)

def safe_float(val, default=0.0):
    if val is None or (isinstance(val, float) and math.isnan(val)):
        return default
    try:
        return float(val)
    except:
        return default

def optional_float(val):
    """A finite float, or None. Missing data must never look like a real reading."""
    if val is None or isinstance(val, bool):
        return None
    try:
        number = float(val)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None

def quote_time(info):
    """Time of the quote itself as reported by Yahoo, not the time we fetched it."""
    seconds = optional_float(info.get("regularMarketTime"))
    if seconds is None or seconds <= 0:
        return None
    try:
        return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError):
        return None

def safe_str(val, default=""):
    return str(val) if val is not None else default

def get_ticker_data(symbol):
    try:
        info = yf.Ticker(symbol).info or {}
        return _quote_from_info(symbol, info)
    except Exception as e:
        return {"symbol": symbol.upper(), "error": str(e)}

def _quote_from_info(symbol, info):
    try:
        result = {
            "symbol": symbol.upper(),
            "name": info.get("longName") or info.get("shortName") or symbol.upper(),
            "price": safe_float(info.get("currentPrice") or info.get("regularMarketPrice")),
            "previousClose": safe_float(info.get("previousClose") or info.get("regularMarketPreviousClose")),
            "open": safe_float(info.get("open") or info.get("regularMarketOpen")),
            "dayHigh": safe_float(info.get("dayHigh") or info.get("regularMarketDayHigh")),
            "dayLow": safe_float(info.get("dayLow") or info.get("regularMarketDayLow")),
            "volume": safe_float(info.get("volume") or info.get("regularMarketVolume")),
            "avgVolume": safe_float(info.get("averageVolume")),
            "marketCap": safe_float(info.get("marketCap")),
            "beta": optional_float(info.get("beta")),
            "debtToEquity": optional_float(info.get("debtToEquity")),
            "trailingPE": optional_float(info.get("trailingPE")),
            "forwardPE": optional_float(info.get("forwardPE")),
            "dividendYield": safe_float(info.get("dividendYield")),
            "fiftyTwoWeekHigh": safe_float(info.get("fiftyTwoWeekHigh")),
            "fiftyTwoWeekLow": safe_float(info.get("fiftyTwoWeekLow")),
            "sector": safe_str(info.get("sector")),
            "industry": safe_str(info.get("industry")),
            "currency": safe_str(info.get("currency"), "USD"),
            "asOf": quote_time(info),
        }

        # Calculate change
        if result["price"] > 0 and result["previousClose"] > 0:
            result["change"] = result["price"] - result["previousClose"]
            result["changePercent"] = (result["change"] / result["previousClose"]) * 100
        else:
            result["change"] = None
            result["changePercent"] = None

        return result
    except Exception as e:
        return {"symbol": symbol.upper(), "error": str(e)}

HISTORICAL_PERIODS = frozenset(("1d", "5d", "1mo", "3mo", "6mo", "1y", "2y", "5y", "10y", "ytd"))
# Keep aligned with lib/market/symbol.ts; includes daily crypto history.
MAX_HISTORICAL_BARS = 3700

# Separate accounting contract: anchored dates, never an unbounded chart period.
MAX_ACCOUNTING_DAYS = 18300
MAX_ACCOUNTING_BARS = 18301


def get_historical_range(symbol, start, through):
    try:
        first = datetime.strptime(start, "%Y-%m-%d")
        last = datetime.strptime(through, "%Y-%m-%d")
        if first.strftime("%Y-%m-%d") != start or last.strftime("%Y-%m-%d") != through:
            raise ValueError()
        if first > last or last.date() > datetime.utcnow().date() or (last - first).days > MAX_ACCOUNTING_DAYS:
            raise ValueError()
    except (ValueError, TypeError):
        return {"error": "Historical accounting range is invalid or exceeds 18,300 days", "code": "ACCOUNTING_RANGE_LIMIT"}
    try:
        hist = yf.Ticker(symbol).history(start=start, end=(last + timedelta(days=1)).strftime("%Y-%m-%d"), interval="1d")
        if len(hist) > MAX_ACCOUNTING_BARS:
            return {"error": "Historical accounting bar limit exceeded", "code": "ACCOUNTING_BAR_LIMIT"}
        records = []
        for date, row in hist.iterrows():
            day = date.strftime("%Y-%m-%d")
            if day < start or day > through:
                return {"error": "Provider returned dates outside the requested interval", "code": "ACCOUNTING_RANGE_UNAVAILABLE"}
            high, low = safe_float(row.get("High")), safe_float(row.get("Low"))
            if not math.isfinite(high) or not math.isfinite(low) or low <= 0 or high < low:
                return {"error": "Provider returned invalid price bars", "code": "ACCOUNTING_RANGE_UNAVAILABLE"}
            records.append({"date": day, "high": high, "low": low})
        return records
    except Exception:
        return {"error": "Historical accounting data unavailable", "code": "ACCOUNTING_RANGE_UNAVAILABLE"}


def get_historical(symbol, period="6mo"):
    # Validate before creating the provider client, including direct CLI callers.
    if period not in HISTORICAL_PERIODS:
        return {"error": "Unsupported historical period", "code": "HISTORICAL_PERIOD_UNSUPPORTED"}
    try:
        ticker = yf.Ticker(symbol)
        hist = ticker.history(period=period, interval="1d")
        # Check before iterating/serializing; never silently truncate valid history.
        if len(hist) > MAX_HISTORICAL_BARS:
            return {"error": "Historical data exceeds the supported bar limit", "code": "HISTORICAL_BAR_LIMIT"}
        if hist.empty:
            return []
        records = []
        for date, row in hist.iterrows():
            records.append({
                "date": date.strftime("%Y-%m-%d"),
                "open": safe_float(row.get("Open")),
                "high": safe_float(row.get("High")),
                "low": safe_float(row.get("Low")),
                "close": safe_float(row.get("Close")),
                "volume": safe_float(row.get("Volume")),
            })
        return records
    except:
        return []

def rsi_series(close, period: int = 14):
    """Wilder RSI for each close after the first `period` changes. Every RSI in the app comes from here."""
    values = [float(v) for v in close if v is not None and math.isfinite(float(v))]
    if len(values) < period + 1:
        return []
    deltas = [b - a for a, b in zip(values, values[1:])]
    avg_gain = sum(max(d, 0) for d in deltas[:period]) / period
    avg_loss = sum(max(-d, 0) for d in deltas[:period]) / period

    def rsi():
        if avg_gain == 0 and avg_loss == 0:
            return 50.0  # no movement at all
        return 100 * avg_gain / (avg_gain + avg_loss)

    series = [rsi()]
    for delta in deltas[period:]:
        avg_gain = (avg_gain * (period - 1) + max(delta, 0)) / period
        avg_loss = (avg_loss * (period - 1) + max(-delta, 0)) / period
        series.append(rsi())
    return series

# Smaller RSI differences between two highs are treated as noise.
DIVERGENCE_MIN_RSI_DROP = 2.0

def bearish_divergence(closes, rsi) -> bool:
    """Price set a higher high in the last 10 sessions than in the 10 before, on a lower RSI."""
    if len(closes) < 20 or len(rsi) < 20:
        return False
    prices, strength = list(closes)[-20:], list(rsi)[-20:]
    prior = max(range(10), key=lambda i: prices[i])
    recent = max(range(10, 20), key=lambda i: prices[i])
    return prices[recent] > prices[prior] and strength[recent] <= strength[prior] - DIVERGENCE_MIN_RSI_DROP

def compute_technical_indicators(hist: pd.DataFrame) -> Dict[str, Any]:
    """Robust technical state for AI insights. Returns None on insufficient history."""
    if hist.empty or len(hist) < 20:
        return {"rsi_14": None, "macd_histogram": None, "bollinger_pct_b": None, "above_sma50": None}

    close = hist["Close"].astype(float)

    rsi = compute_rsi_14(hist)

    ema12 = close.ewm(span=12, adjust=False).mean()
    ema26 = close.ewm(span=26, adjust=False).mean()
    macd_line = ema12 - ema26
    signal = macd_line.ewm(span=9, adjust=False).mean()
    macd_hist = (macd_line - signal).iloc[-1]

    sma20 = close.rolling(20).mean()
    std20 = close.rolling(20).std()
    upper = sma20 + 2 * std20
    lower = sma20 - 2 * std20
    band_width = upper.iloc[-1] - lower.iloc[-1]
    bb_pos = (close.iloc[-1] - lower.iloc[-1]) / band_width if pd.notna(band_width) and band_width != 0 else 0.5

    sma50 = close.rolling(50).mean().iloc[-1] if len(close) >= 50 else None
    above_sma50 = bool(close.iloc[-1] > sma50) if sma50 is not None and pd.notna(sma50) else None

    return {
        "rsi_14": round(rsi, 1) if rsi is not None else None,
        "macd_histogram": round(float(macd_hist), 4) if pd.notna(macd_hist) else None,
        "bollinger_pct_b": round(float(bb_pos), 2) if pd.notna(bb_pos) else None,
        "above_sma50": above_sma50,
    }

def compute_risk_metrics(hist: pd.DataFrame) -> Dict[str, Any]:
    """Annualized volatility, max drawdown, and historical VaR(95%)."""
    if hist.empty or len(hist) < 30:
        return {"ann_vol_pct": None, "max_drawdown_pct": None, "hist_var_95_pct": None}

    rets = hist["Close"].astype(float).pct_change().dropna()
    if rets.empty:
        return {"ann_vol_pct": None, "max_drawdown_pct": None, "hist_var_95_pct": None}

    ann_vol = rets.std() * np.sqrt(252)
    cum = (1 + rets).cumprod()
    peak = cum.cummax()
    drawdown = (cum - peak) / peak
    max_drawdown = drawdown.min()
    var_95 = np.percentile(rets, 5)

    return {
        "ann_vol_pct": round(float(ann_vol * 100), 1) if pd.notna(ann_vol) else None,
        "max_drawdown_pct": round(float(max_drawdown * 100), 1) if pd.notna(max_drawdown) else None,
        "hist_var_95_pct": round(float(var_95 * 100), 2) if pd.notna(var_95) else None,
    }

def simple_statistical_forecast(hist: pd.DataFrame, horizon_days: int = 5) -> Dict[str, Any]:
    """Naive but transparent forward expectation + uncertainty. Do not treat as a primary signal."""
    if hist.empty or len(hist) < 20:
        return {"expected_return_pct": None, "std_err_pct": None, "method": "insufficient_history"}

    rets = hist["Close"].astype(float).pct_change().dropna()
    if rets.empty:
        return {"expected_return_pct": None, "std_err_pct": None, "method": "insufficient_history"}

    mu = rets.mean()
    sigma = rets.std()
    exp_ret = mu * horizon_days

    return {
        "expected_return_pct": round(float(exp_ret * 100), 2) if pd.notna(exp_ret) else None,
        "std_err_pct": round(float(sigma * np.sqrt(horizon_days) * 100), 1) if pd.notna(sigma) else None,
        "method": "historical_mean",
        "horizon_days": horizon_days,
    }

def compute_rsi_14(hist: pd.DataFrame) -> Optional[float]:
    """Latest Wilder RSI(14) on close. Returns None on insufficient bars."""
    if hist.empty:
        return None
    series = rsi_series(hist["Close"])
    return series[-1] if series else None

def compute_atr(df: pd.DataFrame, period: int = 14) -> Optional[float]:
    """Average True Range (simple). Returns None if < period+1 bars.

    ATR sizing enforces constant $ risk across volatility regimes (core of the
    strategy): position size = account_risk / ATR keeps dollar risk stable
    whether the asset is quiet or violent.
    """
    if df.empty or len(df) < period + 1:
        return None
    high = df['High'].astype(float)
    low = df['Low'].astype(float)
    close = df['Close'].astype(float)
    tr = pd.concat([
        high - low,
        (high - close.shift(1)).abs(),
        (low - close.shift(1)).abs()
    ], axis=1).max(axis=1)
    atr = tr.rolling(window=period).mean().iloc[-1]
    return float(atr) if pd.notna(atr) else None

def compute_rolling_correlation(symbols_data: Dict[str, pd.DataFrame], window: int = 20) -> Dict[str, float]:
    """Pairwise correlation of close log returns over the trailing window.

    Used to drive correlation_filter_active: highly correlated risk-on longs
    (e.g. SPX vs NDX both long) concentrate exposure, so the filter prevents
    over-exposure in risk-on regimes. Returns e.g. {"SPX_NDX": 0.87} or {}
    on insufficient data.
    """
    returns = {}
    for sym, df in symbols_data.items():
        if df is None or df.empty or len(df) < window + 1:
            continue
        close = df['Close'].astype(float)
        returns[sym] = np.log(close / close.shift(1)).dropna().tail(window)

    symbols = sorted(returns.keys())
    if len(symbols) < 2:
        return {}

    result = {}
    for i in range(len(symbols)):
        for j in range(i + 1, len(symbols)):
            a, b = symbols[i], symbols[j]
            aligned = pd.concat([returns[a], returns[b]], axis=1, join='inner').dropna()
            if len(aligned) < window // 2:
                continue
            corr = aligned.iloc[:, 0].corr(aligned.iloc[:, 1])
            if pd.notna(corr):
                result[f"{a}_{b}"] = round(float(corr), 2)
    return result

def _infer_asset_class(asset_hint: Optional[str]) -> str:
    """Map a symbol or explicit hint to 'crypto' | 'commodity' | 'index'."""
    hint = str(asset_hint or "").upper()
    if hint in ("CRYPTO",) or "BTC" in hint or "ETH" in hint or hint.endswith("-USD"):
        return "crypto"
    if hint in ("COMMODITY", "GOLD", "OIL", "GC", "CL") or hint.endswith("=F"):
        return "commodity"
    return "index"

def detect_regime_and_signal(hist: pd.DataFrame, asset_hint: Optional[str] = None) -> Dict[str, Any]:
    """
    Minimal viable regime-aware logic (extensible).
    asset_hint: 'index' | 'crypto' | 'commodity' | a raw symbol (auto-detected).
    Returns dict matching the strategy_signals contract.

    Asset-class branching matches observed autocorrelation profiles: indices
    mean-revert on short horizons, crypto trends on momentum, commodities show
    cleaner higher-timeframe trends.
    Rules (do not invent new indicators):
      - index (15m logic approximated on daily for MVP): mean-reversion bias if |RSI-50| > 15
      - crypto: momentum if price > SMA50 and rising
      - commodity: trend if price > SMA200
    Always include atr_value and suggested_risk_pct=0.01 (ATR-normalized constant risk).
    """
    if hist.empty or len(hist) < 50:
        return {"regime": "insufficient_data", "primary_signal": "neutral", "atr_value": None,
                "suggested_risk_pct": 0.01, "correlation_filter_active": False, "notes": "Insufficient history"}

    close_series = hist['Close'].astype(float)
    close = float(close_series.iloc[-1])
    sma50 = float(close_series.rolling(50).mean().iloc[-1])
    sma200 = float(close_series.rolling(200).mean().iloc[-1]) if len(hist) >= 200 else sma50
    rsi = compute_rsi_14(hist)
    atr = compute_atr(hist)

    regime = "mean_reversion"
    signal = "neutral"
    # correlation_filter_active stub prevents over-exposure in risk-on regimes;
    # cross-symbol wiring (compute_rolling_correlation) arrives with the simulator.
    corr_active = False

    asset_class = _infer_asset_class(asset_hint)
    if asset_class == "crypto":
        regime = "momentum"
        signal = "long" if close > sma50 and float(close_series.iloc[-5]) < close else "neutral"
    elif asset_class == "commodity":
        regime = "trend_following"
        signal = "long" if close > sma200 else "neutral"
    else:  # default index / equity
        if rsi is not None and abs(rsi - 50) > 15:
            regime = "mean_reversion"
            signal = "short" if rsi > 65 else ("long" if rsi < 35 else "neutral")

    notes = f"Regime {regime} on {len(hist)} bars. ATR used for sizing."

    return {
        "regime": regime,
        "primary_signal": signal,
        "atr_value": round(atr, 4) if atr is not None else None,
        "suggested_risk_pct": 0.01,
        "correlation_filter_active": corr_active,
        "notes": notes
    }

def get_analyst_data(symbol):
    try:
        ticker = yf.Ticker(symbol)
        info = ticker.info or {}
        result = {
            "targetMeanPrice": safe_float(info.get("targetMeanPrice")),
            "targetHighPrice": safe_float(info.get("targetHighPrice")),
            "targetLowPrice": safe_float(info.get("targetLowPrice")),
            "targetMedianPrice": safe_float(info.get("targetMedianPrice")),
            "numberOfAnalysts": safe_float(info.get("numberOfAnalystOpinions")),
            "recommendationKey": safe_str(info.get("recommendationKey")),
            "recommendationMean": safe_float(info.get("recommendationMean")),
        }
        # Try to get recommendations
        try:
            recs = ticker.recommendations
            if recs is not None and not recs.empty:
                recent = recs.tail(10)
                rec_list = []
                for idx, row in recent.iterrows():
                    rec_list.append({
                        "date": str(idx) if not hasattr(idx, 'strftime') else idx.strftime("%Y-%m-%d"),
                        "firm": safe_str(row.get("Firm")),
                        "toGrade": safe_str(row.get("To Grade")),
                        "fromGrade": safe_str(row.get("From Grade")),
                        "action": safe_str(row.get("Action")),
                    })
                result["recentRecs"] = rec_list
            else:
                result["recentRecs"] = []
        except:
            result["recentRecs"] = []
        return result
    except:
        return {}

def get_news(symbol):
    try:
        ticker = yf.Ticker(symbol)
        news = ticker.news or []
        credibility_map = {
            "reuters.com": "High", "bloomberg.com": "High", "wsj.com": "High",
            "ft.com": "High", "cnbc.com": "High", "nytimes.com": "High",
            "barrons.com": "High", "marketwatch.com": "High",
            "fool.com": "Medium", "seekingalpha.com": "Medium",
            "investopedia.com": "Medium", "yahoo.com": "Medium",
            "finance.yahoo.com": "Medium", "businessinsider.com": "Medium",
            "benzinga.com": "Medium", "thestreet.com": "Medium",
        }
        results = []
        for item in news[:15]:
            content = item.get("content", {}) if isinstance(item, dict) else {}
            title = content.get("title") or item.get("title", "")
            publisher = content.get("provider", {}).get("displayName") or item.get("publisher", "Unknown")
            link = content.get("canonicalUrl", {}).get("url") or item.get("link", "")
            pub_date = content.get("pubDate") or item.get("providerPublishTime", "")

            # Determine credibility
            source_lower = publisher.lower() if publisher else ""
            link_lower = link.lower() if link else ""
            credibility = "Low"
            for domain, cred in credibility_map.items():
                if domain in source_lower or domain in link_lower:
                    credibility = cred
                    break
            if credibility == "Low" and any(kw in source_lower for kw in ["reuters", "bloomberg", "cnbc", "wsj", "barron"]):
                credibility = "High"
            elif credibility == "Low" and any(kw in source_lower for kw in ["seeking", "motley", "benzinga", "yahoo", "insider"]):
                credibility = "Medium"

            results.append({
                "title": title,
                "publisher": publisher,
                "link": link,
                "publishedAt": str(pub_date),
                "credibility": credibility,
            })
        return results
    except:
        return []

NO_TECHNICALS = {"rsi": None, "macd": None, "macdSignal": None, "macdHist": None, "macdHistory": [], "signals": []}

def compute_technicals(symbol, hist=None):
    """Compute RSI, MACD, and detect divergence signals"""
    try:
        if hist is None:
            hist, _ = resolve_history(symbol)
        closes = [] if hist.empty else [float(v) for v in hist["Close"].dropna()]
        if len(closes) < 35:  # 26 + 9 sessions before the MACD signal line means anything
            return dict(NO_TECHNICALS)

        rsi_values = rsi_series(closes)
        rsi = rsi_values[-1]

        # MACD (12, 26, 9)
        def ema(data, span):
            multiplier = 2 / (span + 1)
            result = [data[0]]
            for i in range(1, len(data)):
                result.append((data[i] * multiplier) + (result[-1] * (1 - multiplier)))
            return result

        ema12 = ema(list(closes), 12)
        ema26 = ema(list(closes), 26)
        macd_line = [ema12[i] - ema26[i] for i in range(len(closes))]
        signal_line = ema(macd_line, 9)
        macd_hist = [macd_line[i] - signal_line[i] for i in range(len(macd_line))]

        signals = []

        if rsi > 70:
            signals.append({"type": "warning", "message": "RSI in overbought territory (>70) — historically suggests potential pullback"})
        elif rsi < 30:
            signals.append({"type": "info", "message": "RSI in oversold territory (<30) — historically suggests potential bounce"})

        # MACD crossover signals
        if len(macd_hist) >= 2:
            if macd_hist[-1] < 0 and macd_hist[-2] >= 0:
                signals.append({"type": "warning", "message": "Bearish MACD crossover detected — momentum indicator suggests weakening"})
            elif macd_hist[-1] > 0 and macd_hist[-2] <= 0:
                signals.append({"type": "info", "message": "Bullish MACD crossover detected — momentum indicator suggests strengthening"})

        if bearish_divergence(closes, rsi_values):
            signals.append({"type": "warning", "message": "Potential bearish divergence: price made a higher high while RSI made a lower high"})

        return {
            "rsi": round(rsi, 2),
            "macd": round(macd_line[-1], 4),
            "macdSignal": round(signal_line[-1], 4),
            "macdHist": round(macd_hist[-1], 4),
            "macdHistory": [{"value": round(v, 4)} for v in macd_hist[-30:]],
            "signals": signals,
        }
    except Exception as e:
        return {**NO_TECHNICALS, "error": str(e)}

def weighted_score(parts):
    """Weighted 1-100 score over the parts that exist, with their weights rescaled to 1."""
    present = [(value, weight) for value, weight in parts if value is not None]
    total = sum(weight for _, weight in present)
    return max(1, min(100, round(sum(value * weight for value, weight in present) / total)))

NO_SENTIMENT = {"score": None, "label": "Unavailable", "components": {}}

def compute_sentiment(symbol):
    """Compute Fear/Greed score using momentum, volume, volatility, and news keywords"""
    try:
        ticker = yf.Ticker(symbol)
        hist = ticker.history(period="3mo")
        try:
            news = ticker.news or []
        except Exception:
            news = []
        return _sentiment_from(hist, news)
    except Exception as e:
        return {**NO_SENTIMENT, "error": str(e)}

def _sentiment_from(hist, news):
    try:
        if hist.empty or len(hist) < 20:
            return dict(NO_SENTIMENT)

        closes = hist["Close"].values
        volumes = hist["Volume"].values

        # 1. Momentum score (5-day vs 20-day return)
        ret_5d = (closes[-1] / closes[-5] - 1) * 100 if len(closes) >= 5 else 0
        ret_20d = (closes[-1] / closes[-20] - 1) * 100 if len(closes) >= 20 else 0
        momentum = 50 + (ret_5d * 5)  # Scale to 0-100 range
        momentum = max(0, min(100, momentum))

        # 2. Volume change ratio
        avg_vol_recent = sum(volumes[-5:]) / 5 if len(volumes) >= 5 else 1
        avg_vol_older = sum(volumes[-20:-5]) / 15 if len(volumes) >= 20 else avg_vol_recent
        vol_ratio = avg_vol_recent / max(avg_vol_older, 1)
        volume_score = 50 + (vol_ratio - 1) * 30
        volume_score = max(0, min(100, volume_score))

        # 3. Volatility (recent vs historical)
        if len(closes) >= 20:
            recent_returns = [(closes[i]/closes[i-1] - 1) for i in range(max(1, len(closes)-5), len(closes))]
            hist_returns = [(closes[i]/closes[i-1] - 1) for i in range(1, len(closes))]
            recent_vol = (sum([r**2 for r in recent_returns]) / max(len(recent_returns), 1)) ** 0.5
            hist_vol = (sum([r**2 for r in hist_returns]) / max(len(hist_returns), 1)) ** 0.5
            vol_ratio_score = recent_vol / max(hist_vol, 0.0001)
            volatility_score = max(0, min(100, 50 - (vol_ratio_score - 1) * 30))
        else:
            volatility_score = 50

        # 4. News keyword sentiment (simplified)
        try:
            positive_keywords = ["surge", "rally", "beat", "upgrade", "growth", "bullish", "strong", "record", "boost", "gain", "buy", "outperform"]
            negative_keywords = ["crash", "plunge", "miss", "downgrade", "bearish", "weak", "decline", "loss", "sell", "warning", "risk", "fear"]
            pos_count = 0
            neg_count = 0
            for item in news[:10]:
                content = item.get("content", {}) if isinstance(item, dict) else {}
                title = (content.get("title") or item.get("title", "")).lower()
                for kw in positive_keywords:
                    if kw in title:
                        pos_count += 1
                for kw in negative_keywords:
                    if kw in title:
                        neg_count += 1
            total = pos_count + neg_count
            if not news:
                news_score = None  # no headlines is missing data, not a neutral mood
            elif total > 0:
                news_score = (pos_count / total) * 100
            else:
                news_score = 50
        except Exception:
            news_score = None

        score = weighted_score([(momentum, 0.35), (volume_score, 0.2), (volatility_score, 0.2), (news_score, 0.25)])

        if score >= 75:
            label = "Extreme Greed"
        elif score >= 55:
            label = "Greed"
        elif score >= 45:
            label = "Neutral"
        elif score >= 25:
            label = "Fear"
        else:
            label = "Extreme Fear"

        return {
            "score": score,
            "label": label,
            "components": {
                "momentum": round(momentum, 1),
                "volumeChange": round(volume_score, 1),
                "volatility": round(volatility_score, 1),
                "newsSentiment": None if news_score is None else round(news_score, 1),
            }
        }
    except Exception as e:
        return {**NO_SENTIMENT, "error": str(e)}

def compute_risk_score(symbol):
    """Risk score from beta, realized-volatility rank, and D/E ratio"""
    try:
        ticker = yf.Ticker(symbol)
        return _risk_from(ticker.history(period="1y"), ticker.info or {})
    except Exception as e:
        return {"score": None, "components": {}, "error": str(e)}

def _risk_from(hist, info):
    try:
        # Beta component (0-100, higher beta = higher risk)
        beta = optional_float(info.get("beta"))
        beta_score = None if beta is None else min(100, max(0, (beta - 0.5) * 40 + 30))

        # Where today's 20-day realized volatility ranks within the past year.
        # This is price-based. It is not implied volatility (IV) from options.
        vol_rank = None
        if not hist.empty:
            closes = [float(v) for v in hist["Close"].dropna()]
            returns = [(closes[i]/closes[i-1] - 1) for i in range(1, len(closes))]
            window = 20
            vols = [(sum(r**2 for r in returns[i-window:i]) / window) ** 0.5 for i in range(window, len(returns) + 1)]
            if len(vols) >= 20:  # a rank over a handful of days means nothing
                vol_rank = sum(1 for v in vols if v <= vols[-1]) / len(vols) * 100

        # D/E ratio component: 0=0, 100=50, 200=100
        de_ratio = optional_float(info.get("debtToEquity"))
        de_score = None if de_ratio is None else min(100, max(0, de_ratio / 2))

        parts = [(beta_score, 0.4), (vol_rank, 0.35), (de_score, 0.25)]
        # One input alone is not a composite. Two or more are reweighted and listed.
        available = sum(1 for value, _ in parts if value is not None)

        def rounded(value, digits):
            return None if value is None else round(value, digits)

        return {
            "score": weighted_score(parts) if available >= 2 else None,
            "components": {
                "beta": rounded(beta, 2),
                "betaScore": rounded(beta_score, 1),
                "volRank": rounded(vol_rank, 1),
                "debtToEquity": rounded(de_ratio, 2),
                "deScore": rounded(de_score, 1),
            }
        }
    except Exception as e:
        return {"score": None, "components": {}, "error": str(e)}

NO_POSITION = {"kellyPercent": None, "suggestedPercent": None, "winRate": None, "avgWin": None, "avgLoss": None}

def compute_position_sizing(symbol):
    """Kelly Criterion position sizing"""
    try:
        hist = yf.Ticker(symbol).history(period="1y")
        closes = [] if hist.empty else [float(v) for v in hist["Close"].dropna()]
        returns = [(closes[i]/closes[i-1] - 1) for i in range(1, len(closes))]
        wins = [r for r in returns if r > 0]
        losses = [r for r in returns if r < 0]
        # Kelly needs both outcomes. Without them there is no size to suggest.
        if len(closes) < 30 or not wins or not losses:
            return dict(NO_POSITION)

        win_rate = len(wins) / len(returns)
        avg_win = sum(wins) / len(wins)
        avg_loss = abs(sum(losses) / len(losses))

        # Kelly Criterion: f = (bp - q) / b where b = avg_win/avg_loss, p = win_rate, q = 1-p
        b = avg_win / avg_loss
        kelly = (b * win_rate - (1 - win_rate)) / max(b, 0.01)
        kelly_pct = max(0, min(25, kelly * 100))  # Cap at 25%

        return {
            "kellyPercent": round(kelly_pct, 2),
            "suggestedPercent": round(kelly_pct * 0.5, 2),  # Half-Kelly for safety
            "winRate": round(win_rate * 100, 1),
            "avgWin": round(avg_win * 100, 3),
            "avgLoss": round(avg_loss * 100, 3),
        }
    except Exception as e:
        return {**NO_POSITION, "error": str(e)}

def get_exit_signals(symbol, technicals=None):
    """Check exit strategy conditions"""
    try:
        ticker = yf.Ticker(symbol)
        info = ticker.info or {}
        technicals = technicals or compute_technicals(symbol)

        alerts = []

        # Check if price exceeds analyst target by 1+ std deviation
        price = safe_float(info.get("currentPrice") or info.get("regularMarketPrice"))
        target_mean = safe_float(info.get("targetMeanPrice"))
        target_high = safe_float(info.get("targetHighPrice"))
        target_low = safe_float(info.get("targetLowPrice"))

        if target_mean > 0 and price > 0:
            if target_high > 0 and target_low > 0:
                target_std = (target_high - target_low) / 4  # Approximate std dev
                if price > target_mean + target_std:
                    alerts.append({
                        "type": "exit",
                        "severity": "high",
                        "message": f"Price (${price:.2f}) exceeds analyst mean target (${target_mean:.2f}) by more than 1 standard deviation — historically suggests overextension"
                    })

        # Add technical signals
        for sig in technicals.get("signals", []):
            if sig["type"] == "warning":
                alerts.append({
                    "type": "exit",
                    "severity": "medium",
                    "message": sig["message"]
                })

        return {"alerts": alerts, "technicals": technicals}
    except Exception as e:
        return {"alerts": [], "error": str(e)}

def get_macro_data():
    """Get macro indicators: VIX, S&P 500, Treasury yields"""
    try:
        result = {}

        # VIX
        vix = yf.Ticker("^VIX")
        vix_info = vix.info or {}
        result["vix"] = {
            "value": safe_float(vix_info.get("regularMarketPrice") or vix_info.get("previousClose")),
            "change": safe_float(vix_info.get("regularMarketChangePercent")),
        }

        # S&P 500
        spy = yf.Ticker("^GSPC")
        spy_info = spy.info or {}
        spy_price = safe_float(spy_info.get("regularMarketPrice") or spy_info.get("previousClose"))
        spy_prev = safe_float(spy_info.get("previousClose") or spy_info.get("regularMarketPreviousClose"))
        result["sp500"] = {
            "value": spy_price,
            "change": ((spy_price / spy_prev - 1) * 100) if spy_prev > 0 else 0,
        }

        # 10Y Treasury
        tnx = yf.Ticker("^TNX")
        tnx_info = tnx.info or {}
        result["treasury10y"] = {
            "value": safe_float(tnx_info.get("regularMarketPrice") or tnx_info.get("previousClose")),
            "change": safe_float(tnx_info.get("regularMarketChangePercent")),
        }

        # 13-week Treasury bill: a live market rate that tracks the Fed's policy rate closely.
        # Yahoo has no Fed Funds quote, and a typed-in number goes stale without warning.
        irx_info = yf.Ticker("^IRX").info or {}
        result["treasury3m"] = {
            "value": safe_float(irx_info.get("regularMarketPrice") or irx_info.get("previousClose")),
            "change": safe_float(irx_info.get("regularMarketChangePercent")),
        }

        # Market status
        from datetime import datetime
        import pytz
        et = pytz.timezone("US/Eastern")
        now = datetime.now(et)
        is_weekday = now.weekday() < 5
        hour = now.hour
        minute = now.minute
        is_open = is_weekday and ((hour == 9 and minute >= 30) or (10 <= hour < 16))
        result["marketStatus"] = "Open" if is_open else "Closed"

        return result
    except Exception as e:
        return {"error": str(e)}

def search_ticker(query):
    """Search for ticker symbols"""
    try:
        # Common tickers for quick matching
        common = {
            "AAPL": "Apple Inc.", "MSFT": "Microsoft Corporation", "GOOGL": "Alphabet Inc.",
            "AMZN": "Amazon.com Inc.", "META": "Meta Platforms Inc.", "TSLA": "Tesla Inc.",
            "NVDA": "NVIDIA Corporation", "JPM": "JPMorgan Chase & Co.", "V": "Visa Inc.",
            "JNJ": "Johnson & Johnson", "WMT": "Walmart Inc.", "PG": "Procter & Gamble",
            "MA": "Mastercard Inc.", "UNH": "UnitedHealth Group", "HD": "Home Depot Inc.",
            "DIS": "Walt Disney Company", "NFLX": "Netflix Inc.", "PYPL": "PayPal Holdings",
            "ADBE": "Adobe Inc.", "CRM": "Salesforce Inc.", "AMD": "Advanced Micro Devices",
            "INTC": "Intel Corporation", "BA": "Boeing Company", "GS": "Goldman Sachs",
            "COIN": "Coinbase Global", "SQ": "Block Inc.", "SHOP": "Shopify Inc.",
            "UBER": "Uber Technologies", "ABNB": "Airbnb Inc.", "SNAP": "Snap Inc.",
            "PLTR": "Palantir Technologies", "SOFI": "SoFi Technologies",
            "SPY": "SPDR S&P 500 ETF", "QQQ": "Invesco QQQ Trust",
            "IWM": "iShares Russell 2000", "GLD": "SPDR Gold Shares",
        }
        query_upper = query.upper()
        results = []
        for sym, name in common.items():
            if query_upper in sym or query.lower() in name.lower():
                results.append({"symbol": sym, "name": name})

        # Also try yfinance search
        if not results or len(results) < 3:
            try:
                t = yf.Ticker(query_upper)
                info = t.info or {}
                if info.get("symbol"):
                    results.insert(0, {
                        "symbol": info["symbol"],
                        "name": info.get("longName") or info.get("shortName") or query_upper,
                    })
            except:
                pass

        return results[:10]
    except:
        return []

def get_trends(symbol):
    """Extract trending keywords from news"""
    try:
        news = get_news(symbol)
        keyword_categories = {
            "AI Integration": ["ai", "artificial intelligence", "machine learning", "chatgpt", "generative"],
            "Earnings": ["earnings", "revenue", "profit", "quarterly", "eps", "guidance"],
            "Supply Chain": ["supply chain", "logistics", "shipping", "shortage"],
            "Regulation": ["regulation", "antitrust", "sec", "compliance", "lawsuit"],
            "M&A Activity": ["acquisition", "merger", "buyout", "deal"],
            "Market Sentiment": ["rally", "selloff", "bull", "bear", "correction"],
            "Innovation": ["launch", "product", "patent", "innovation", "breakthrough"],
            "ESG": ["climate", "esg", "sustainability", "green", "carbon"],
        }
        found = {}
        for item in news:
            title = item.get("title", "").lower()
            for category, keywords in keyword_categories.items():
                for kw in keywords:
                    if kw in title:
                        found[category] = found.get(category, 0) + 1

        trends = [{"topic": k, "mentions": v} for k, v in sorted(found.items(), key=lambda x: -x[1])]
        return trends[:6]
    except:
        return []

def build_card(symbol):
    """Grid/sidebar card: quote + sentiment + risk from a single Yahoo fetch."""
    symbol = (symbol or "").strip()
    if not symbol:
        return {"symbol": "", "error": "symbol required"}
    try:
        ticker = yf.Ticker(symbol)
        info = ticker.info or {}
        hist = ticker.history(period="1y")
        try:
            news = ticker.news or []
        except Exception:
            news = []
    except Exception as e:
        return {"symbol": symbol.upper(), "error": str(e)[:200]}

    card = _quote_from_info(symbol, info)
    if card.get("error"):
        return card
    # compute_sentiment normally reads 3 months; ~63 sessions is the same window.
    card["sentiment"] = _sentiment_from(hist.tail(63), news)
    card["risk"] = _risk_from(hist, info)
    return card

def resolve_history(symbol: str):
    """Yahoo daily bars for quant/strategy. Returns (hist_df, source)."""
    try:
        hist = yf.Ticker(symbol).history(period="1y")
    except Exception:
        hist = pd.DataFrame()
    return hist, "yahoo"

if __name__ == "__main__":
    action = sys.argv[1] if len(sys.argv) > 1 else "help"
    symbol = sys.argv[2] if len(sys.argv) > 2 else ""

    if action == "ticker":
        ticker = get_ticker_data(symbol)
        ticker["data_sources"] = {"quote": "yahoo", "fundamentals": "yahoo"}
        print(json.dumps(ticker))
    elif action == "historical-range":
        print(json.dumps(get_historical_range(symbol, sys.argv[3] if len(sys.argv) > 3 else "", sys.argv[4] if len(sys.argv) > 4 else "")))
    elif action == "historical":
        period = sys.argv[3] if len(sys.argv) > 3 else "6mo"
        print(json.dumps(get_historical(symbol, period)))
    elif action == "analyst":
        print(json.dumps(get_analyst_data(symbol)))
    elif action == "news":
        print(json.dumps(get_news(symbol)))
    elif action == "sentiment":
        print(json.dumps(compute_sentiment(symbol)))
    elif action == "risk":
        print(json.dumps(compute_risk_score(symbol)))
    elif action == "technicals":
        print(json.dumps(compute_technicals(symbol)))
    elif action == "position":
        print(json.dumps(compute_position_sizing(symbol)))
    elif action == "exit":
        print(json.dumps(get_exit_signals(symbol)))
    elif action == "macro":
        print(json.dumps(get_macro_data()))
    elif action == "search":
        print(json.dumps(search_ticker(symbol)))
    elif action == "trends":
        print(json.dumps(get_trends(symbol)))
    elif action == "card":
        print(json.dumps(build_card(symbol)))
    elif action == "cards":
        symbols = [s.strip() for s in (symbol or "").split(",") if s.strip()][:40]
        print(json.dumps({"cards": [build_card(s) for s in symbols]}))
    elif action == "snapshots":
        # Yahoo-only batch quotes for Insights watchlist context
        symbols = [s.strip() for s in (symbol or "").split(",") if s.strip()]
        quotes = {}
        for sym in symbols:
            t = get_ticker_data(sym)
            if not t.get("error") and t.get("changePercent") is not None:
                quotes[sym.upper()] = {
                    "symbol": sym.upper(),
                    "price": t.get("price", 0),
                    "changePercent": t.get("changePercent", 0),
                    "name": t.get("name", sym.upper()),
                }
        print(json.dumps({"configured": False, "quotes": quotes}))
    elif action == "full":
        hist, hist_src = resolve_history(symbol)
        ticker = get_ticker_data(symbol)

        try:
            quant_indicators = compute_technical_indicators(hist)
            risk_metrics = compute_risk_metrics(hist)
            predictive = simple_statistical_forecast(hist)
            strategy_signals = detect_regime_and_signal(hist, asset_hint=symbol)
        except Exception as e:
            print(f"Quant/strategy computation failed for {symbol}: {e}", file=sys.stderr)
            quant_indicators = {"rsi_14": None, "macd_histogram": None, "bollinger_pct_b": None, "above_sma50": None}
            risk_metrics = {"ann_vol_pct": None, "max_drawdown_pct": None, "hist_var_95_pct": None}
            predictive = {
                "expected_return_pct": None,
                "std_err_pct": None,
                "method": "computation_failed",
                "horizon_days": 5,
            }
            strategy_signals = {
                "regime": "insufficient_data",
                "primary_signal": "neutral",
                "atr_value": None,
                "suggested_risk_pct": 0.01,
                "correlation_filter_active": False,
                "notes": str(e)[:200],
            }

        technicals = compute_technicals(symbol, hist)
        result = {
            "ticker": ticker,
            "analyst": get_analyst_data(symbol),
            "sentiment": compute_sentiment(symbol),
            "risk": compute_risk_score(symbol),
            "technicals": technicals,
            "quant_indicators": quant_indicators,
            "risk_metrics": risk_metrics,
            "predictive": predictive,
            "strategy_signals": strategy_signals,
            "data_sources": {
                "quote": "yahoo",
                "history": hist_src,
                "news": "yahoo",
                "sentiment": "yahoo",
                "fundamentals": "yahoo",
            },
            "position": compute_position_sizing(symbol),
            "exit": get_exit_signals(symbol, technicals),
            "news": get_news(symbol),
            "trends": get_trends(symbol),
        }
        print(json.dumps(result))
    elif action == "youtube":
        # Thin passthrough so runPython(['youtube', ...]) hits youtube_ingest.py
        try:
            from youtube_ingest import dispatch_cli
        except ImportError as e:
            print(json.dumps({"error": f"youtube_ingest unavailable: {e}"}))
        else:
            print(json.dumps(dispatch_cli(sys.argv[2:])))
    else:
        print(json.dumps({"error": f"Unknown action: {action}"}))
