declare module 'lunar-javascript' {
  export class Lunar {
    static fromDate(d: Date): Lunar
    getMonthInChinese(): string
    getDayInChinese(): string
    getYearInGanZhi(): string
    getMonthInGanZhi(): string
    getYearShengXiao(): string
    getFestivals(): string[]
    getJieQi(): string
    getJieQiTable(): Record<string, unknown>
    getDayYi(): string[]
  }
  export class Solar {
    static fromDate(d: Date): Solar
    static fromYmd(y: number, m: number, d: number): Solar
    getLunar(): Lunar
    getFestivals(): string[]
    getWeek(): number
  }
}
