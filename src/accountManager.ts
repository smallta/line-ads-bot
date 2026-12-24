import { MetaService } from './metaService.js';
import { runtimeState, KNOWN_ACCOUNTS } from './config.js';

export interface AdAccountInfo {
  id: string;
  name: string;
  currency: string;
  statusLabel: string;
  shortName: string;
}

// 帳號快取（記憶體中快取 10 分鐘，避免每次切換重複請求 Meta API）
let cachedAccounts: AdAccountInfo[] | null = null;
let lastCacheTime = 0;
const CACHE_TTL_MS = 10 * 60 * 1000;

export class AccountManager {
  /**
   * 取得目前 Token 授權所能存取的所有廣告帳號清單（動態同步 Meta Graph API）
   */
  public static async getAccessibleAccounts(forceRefresh = false): Promise<AdAccountInfo[]> {
    const now = Date.now();
    if (!forceRefresh && cachedAccounts && now - lastCacheTime < CACHE_TTL_MS) {
      return cachedAccounts;
    }

    try {
      const metaAccounts = await MetaService.listAccessibleAccounts();
      const list: AdAccountInfo[] = metaAccounts.map((acc) => {
        let short = acc.name;
        // 智慧簡化長名稱，方便手機排版與點擊
        if (acc.name.includes('DR. Wu') || acc.name.includes('Dr. Wu')) {
          short = acc.name.includes('蝦皮') ? 'DR.WU 蝦皮' : 'DR.WU';
        } else if (acc.name.includes('科懋')) {
          short = acc.name.includes('PChome') ? '科懋 PChome' : '科懋';
        } else if (acc.name.includes('生活用品')) {
          short = '生活用品';
        } else if (acc.name.includes('蔚然頌缽')) {
          short = '蔚然頌缽';
        } else if (acc.name.includes('頌缽')) {
          short = '頌缽 new';
        } else if (acc.name.includes('生鮮') || acc.name.includes('生鮮美食')) {
          short = '生鮮與醫美';
        } else if (acc.name.includes('美妝保養') || acc.name.includes('心靈保健')) {
          short = '美妝與心靈';
        } else if (acc.name.includes('悅姿')) {
          short = '悅姿醫美';
        }

        return {
          id: acc.id,
          name: acc.name,
          currency: acc.currency,
          statusLabel: acc.statusLabel,
          shortName: short,
        };
      });

      cachedAccounts = list;
      lastCacheTime = now;
      return list;
    } catch (e: any) {
      console.warn('⚠️ [AccountManager] 動態獲取帳號清單失敗，使用本地備援配置:', e.message);
      // 容錯降級保底
      return Object.entries(KNOWN_ACCOUNTS).map(([k, v]) => ({
        id: v.id,
        name: v.name,
        currency: v.currency,
        statusLabel: 'ACTIVE',
        shortName: k,
      }));
    }
  }

  /**
   * 智慧比對並切換廣告帳號（支援模糊搜尋、ID、別名、自然語言前綴清洗）
   */
  public static async matchAndSwitchAccount(userInput: string): Promise<{
    success: boolean;
    account?: AdAccountInfo;
    error?: string;
    availableAccounts?: AdAccountInfo[];
  }> {
    const accounts = await this.getAccessibleAccounts();

    // 清洗輸入字串：移除常見口語前綴、列表編號與帳號查詢關鍵字（例如「1.」、「1」、「幫我切換到」、「換成」等）
    let clean = userInput
      .replace(/^(1\.|2\.|3\.|1|2|3)[\s、.]*/i, '')
      .replace(/^(請|幫我|我要)?(切換|換帳號|換\s*帳號|換到|換成|選|設為|改為|看)/i, '')
      .replace(/^(廣告|帳號|目標|到|成|至|為)/i, '')
      .replace(/^(有哪些|所有|全部)?(廣告|帳號|目標|清單|列表)/i, '')
      .replace(/^(有哪些|所有|全部)/i, '')
      .replace(/^[:：\s]+|[:：\s]+$/g, '')
      .trim();

    // 若清洗後為空（例如僅輸入「換帳號」、「切換」、「1.」、「有哪些帳號」等），直接返回所有可用帳號清單供用戶點選
    if (!clean) {
      return { success: false, availableAccounts: accounts };
    }

    const cleanLower = clean.toLowerCase();
    const cleanDigits = clean.replace(/[^0-9]/g, '');

    // 1. 純數字 ID 或 act_ 前綴精準比對 (如 act_XXXXXXXXXXXXXXXX)
    if (cleanDigits.length >= 6) {
      const targetId = clean.startsWith('act_') ? clean : `act_${cleanDigits}`;
      const found = accounts.find((a) => a.id === targetId || a.id.replace('act_', '') === cleanDigits);
      if (found) {
        runtimeState.currentAdAccountId = found.id;
        runtimeState.currentAccountName = found.shortName || found.name;
        return { success: true, account: found };
      }
      // 若是合法格式但不在當前清單中，依然允許切換並綁定
      runtimeState.currentAdAccountId = targetId;
      runtimeState.currentAccountName = targetId;
      return {
        success: true,
        account: { id: targetId, name: targetId, currency: 'TWD', statusLabel: 'CUSTOM', shortName: targetId },
      };
    }

    // 2. 名稱完全匹配（忽略大小寫、空白與符號）
    const sanitize = (s: string) => s.toLowerCase().replace(/[\s\._\-\(\)【】]/g, '');
    const cleanSanitized = sanitize(clean);

    let match = accounts.find(
      (a) =>
        sanitize(a.shortName) === cleanSanitized ||
        sanitize(a.name) === cleanSanitized
    );

    // 3. 雙向包含模糊搜尋 (Fuzzy Containment) - 至少需 2 個字元，嚴禁單一字元/數字亂比對 (例如避免 "1" 誤配 "91FB")
    if (!match && cleanSanitized.length >= 2) {
      match = accounts.find(
        (a) =>
          sanitize(a.shortName).includes(cleanSanitized) ||
          sanitize(a.name).includes(cleanSanitized) ||
          cleanSanitized.includes(sanitize(a.shortName))
      );
    }

    // 4. 特殊別名與常見口語對映
    // 12/24 M5b: 從硬寫 act_id 改用 KNOWN_ACCOUNTS alias lookup（data-driven）
    // 目的：
    //   (a) 不再把 8 個 act_id 進 git（git 洩漏源清理）
    //   (b) 當 config.ts 的 KNOWN_ACCOUNTS 被 ACCOUNT_CONFIGS_JSON env 覆蓋時，這裡會自動跟著指到新 id（原本 bug：env 改了這裡沒改）
    // Pattern 順序重要：specific match（含副詞）要在 general 前面
    if (!match) {
      const FUZZY_PATTERNS: Array<{ match: (s: string) => boolean; alias: string }> = [
        { match: (s) => (s.includes('drwu') || s.includes('dr.wu') || s.includes('達爾膚')) && (s.includes('蝦皮') || s.includes('cpas')), alias: 'DR.WU 蝦皮' },
        { match: (s) => s.includes('drwu') || s.includes('dr.wu') || s.includes('達爾膚'), alias: 'DR.WU' },
        { match: (s) => s.includes('科懋') && s.includes('pchome'), alias: '科懋 PChome' },
        { match: (s) => s.includes('科懋'), alias: '科懋' },
        { match: (s) => s.includes('頌缽') && s.includes('new'), alias: '頌缽 new' },
        { match: (s) => s.includes('頌缽'), alias: '蔚然頌缽' },
        { match: (s) => s.includes('生活') || s.includes('公益國際'), alias: '生活用品' },
        { match: (s) => s.includes('生鮮') || s.includes('美食') || s === '醫美' || s.includes('生鮮醫美'), alias: '生鮮美食' },
        { match: (s) => s.includes('美妝') || s.includes('心靈'), alias: '美妝保養' },
        { match: (s) => s.includes('悅姿'), alias: '悅姿醫美' },
      ];
      for (const p of FUZZY_PATTERNS) {
        if (p.match(cleanLower)) {
          const targetMeta = KNOWN_ACCOUNTS[p.alias];
          if (targetMeta) {
            const found = accounts.find((a) => a.id === targetMeta.id);
            if (found) { match = found; break; }
          }
        }
      }
    }

    if (match) {
      runtimeState.currentAdAccountId = match.id;
      runtimeState.currentAccountName = match.shortName || match.name;
      return { success: true, account: match };
    }

    return {
      success: false,
      error: `找不到相符的廣告帳號「${clean}」`,
      availableAccounts: accounts,
    };
  }
}
