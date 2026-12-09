import { useState } from 'react'
import type { WidgetConfig } from '@shared/types'
import { call, useApp, useTick } from '../api'
import { fmtDateCN, pad2, weatherText } from '@shared/util'
import { lunarLine } from '../lib/lunar'
import { WidgetShell } from '../components/WidgetShell'
import { useWeather } from '../lib/weather'

export function ClockWidget({ cfg }: { cfg: WidgetConfig }) {
  const app = useApp()!
  const set = app.db.settings
  useTick(1000)
  const weather = useWeather(cfg.showWeather)
  const [flip, setFlip] = useState(false)

  const now = new Date()
  const hh = set.hourFormat === '12' ? ((now.getHours() + 11) % 12) + 1 : now.getHours()
  const ampm = now.getHours() < 12 ? '上午' : '下午'
  const today = weather?.days?.[0]

  return (
    <WidgetShell cfg={cfg}>
      <div className="clock-wrap">
        <div className="clock-time" onDoubleClick={() => setFlip((v) => !v)}>
          {flip ? fmtDateCN(now) : `${hh}:${pad2(now.getMinutes())}`}
          {!flip && set.clockSeconds && <span className="sec">{pad2(now.getSeconds())}</span>}
          {!flip && set.hourFormat === '12' && (
            <span style={{ fontSize: 11, color: 'var(--muted)', marginLeft: 2 }}>{ampm}</span>
          )}
        </div>
        {!flip && (
          <>
            <div className="clock-date">
              <span>{fmtDateCN(now)}</span>
              {cfg.showLunar && <span className="clock-lunar">{lunarLine(now)}</span>}
            </div>

            {cfg.showWeather && (
              <div className="clock-weather">
                <span className="ico">{weather?.icon ?? '🌡️'}</span>
                <div>
                  <div className="num">{weather ? `${weather.temp}°` : '--°'}</div>
                  <div className="desc">
                    {weather ? weather.text : '天气获取中'}
                    {today ? ` ${today.tMin}° / ${today.tMax}°` : ''}
                  </div>
                </div>
                <span style={{ flex: '1 1 auto' }} />
                <div className="desc" style={{ textAlign: 'right' }}>
                  <div>{weather?.city ?? set.weatherCity?.name ?? '未设置城市'}</div>
                  <div>
                    {today ? `${today.tMin}° ~ ${today.tMax}°` : ' '}
                    {weather ? ` · ${weather.feelsLike}°体感` : ''}
                  </div>
                </div>
              </div>
            )}

            {cfg.showWeather && weather && weather.days.length > 0 && (
              <div className="forecast">
                {weather.days.slice(0, 7).map((d, i) => {
                  const dt = new Date(d.date)
                  return (
                    <div className="fc" key={d.date} title={`${d.text} ${d.tMin}°~${d.tMax}° ${d.pop}%`}>
                      <span className="d">{i === 0 ? '今' : `${dt.getMonth() + 1}/${dt.getDate()}`}</span>
                      <span className="i">{d.icon}</span>
                      <span className="t">{d.tMax}°</span>
                    </div>
                  )
                })}
              </div>
            )}
          </>
        )}
        {flip && (
          <div className="clock-date" style={{ marginTop: 6 }}>
            <span>{weather ? weatherText(weather.code) : ''}</span>
            <span className="clock-lunar">{lunarLine(now)}</span>
            <span style={{ flex: '1 1 auto' }} />
            <button className="ghost-btn" onClick={() => call('app:openControl', 'weather')}>
              换城市
            </button>
          </div>
        )}
      </div>
    </WidgetShell>
  )
}
