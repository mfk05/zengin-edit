// 全銀ファイルの読み込み・文字コード変換（エディタと差分チェッカーの共通処理）
const ZENGIN_RECORD_LENGTH = 120;

// 全銀ファイルのバイト列をレコード単位の文字列に分割する
// 改行あり・改行なし、Shift-JIS・UTF-8・UTF-16に対応
function readZenginRecords(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    
    const unicodeText = decodeUnicode(bytes);
    const isUnicode = unicodeText !== null;
    // UTF-8/UTF-16は文字単位、Shift-JISは全角混在でもずれないようバイト単位で区切る
    const units = isUnicode ? Array.from(unicodeText, c => c.codePointAt(0)) : bytes;
    const decoder = new TextDecoder('shift-jis');
    const toText = part => isUnicode ? String.fromCodePoint(...part) : decoder.decode(part);
    
    // 末尾のEOF(0x1A)・NULを除外
    let end = units.length;
    while (end > 0 && (units[end - 1] === 0x1A || units[end - 1] === 0x00)) end--;
    
    const records = [];
    const pushRecord = part => {
        const text = toText(part);
        if (text.trim() !== '') records.push(text);
    };
    
    let hasLineBreaks = false;
    let start = 0;
    for (let i = 0; i <= end; i++) {
        const isBreak = i < end && (units[i] === 0x0D || units[i] === 0x0A);
        if (i < end && !isBreak) continue;
        
        const line = units.slice(start, i);
        start = i + 1;
        
        if (line.length >= ZENGIN_RECORD_LENGTH * 2) {
            // 改行なしで複数レコードが連結されている
            for (let p = 0; p < line.length; p += ZENGIN_RECORD_LENGTH) {
                pushRecord(line.slice(p, p + ZENGIN_RECORD_LENGTH));
            }
        } else {
            if (isBreak && line.length > 0) hasLineBreaks = true;
            pushRecord(line);
        }
    }
    
    return { records, hasLineBreaks };
}

// UTF-8/UTF-16ならデコードした文字列、それ以外（Shift-JIS）はnullを返す
function decodeUnicode(bytes) {
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) return new TextDecoder('utf-16le').decode(bytes);
    if (bytes[0] === 0xFE && bytes[1] === 0xFF) return new TextDecoder('utf-16be').decode(bytes);
    if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return new TextDecoder('utf-8').decode(bytes);
    
    // BOMなしUTF-8。Shift-JISの半角カナが偶然UTF-8として読める場合があるため、
    // ASCII以外がすべて日本語の文字になるときだけUTF-8とみなす
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (/[^\x00-\x7F]/.test(text) && !/[\u0080-\u2FFF]/.test(text)) return text;
    } catch (e) {
        // UTF-8ではない
    }
    return null;
}

// 読み込んだレコードの確認。問題があればメッセージ、なければnullを返す
function getZenginLoadError(records) {
    const headerCount = records.filter(record => record.charAt(0) === '1').length;
    if (headerCount === 0) {
        return 'ヘッダーレコードが見つかりません。全銀データファイルか確認してください。';
    }
    if (headerCount > 1) {
        return `ヘッダーレコードが${headerCount}件あります。複数の依頼人・振込指定日をまとめたファイルには対応していません。ヘッダーごとにファイルを分けてください。`;
    }
    
    const fullWidthError = getFullWidthError(records);
    if (fullWidthError) return fullWidthError;
    
    if (!records.some(record => record.charAt(0) === '2')) {
        return '振込明細（データレコード）が見つかりません。1レコード120バイトの全銀データか確認してください。';
    }
    return null;
}

// 全角文字など1バイトで表せない文字があると項目の位置がずれるため、その場所を返す
function getFullWidthError(records) {
    let detailNumber = 0;
    for (const record of records) {
        const type = record.charAt(0);
        if (type === '2') detailNumber++;
        
        const found = record.match(/[^\x00-\x7F\uFF61-\uFF9F]+/u);
        if (found) {
            const place = { '1': 'ヘッダー', '2': `${detailNumber}件目の明細`, '8': 'トレーラ' }[type] || 'エンドレコード';
            return `${place}に全角文字など使用できない文字「${found[0]}」があります。項目の位置がずれて金額などが正しく扱えないため、半角文字に直してください。`;
        }
    }
    return null;
}

// 文字列をShift-JISのバイト列に変換する。変換できない文字があれば例外を投げる
let sjisEncodeMap = null;
function encodeShiftJIS(text) {
    if (!sjisEncodeMap) sjisEncodeMap = buildSjisEncodeMap();
    
    const result = [];
    for (const char of text) {
        const code = sjisEncodeMap.get(char);
        if (code === undefined) {
            throw new Error(`Shift-JISに変換できない文字「${char}」が含まれています`);
        }
        if (code > 0xFF) result.push(code >> 8);
        result.push(code & 0xFF);
    }
    return new Uint8Array(result);
}

// ブラウザのShift-JISデコーダーから逆引き表を作る
function buildSjisEncodeMap() {
    const decoder = new TextDecoder('shift-jis');
    const map = new Map();
    const add = (code, bytes) => {
        const char = decoder.decode(new Uint8Array(bytes));
        if (Array.from(char).length === 1 && char !== '\uFFFD' && !map.has(char)) map.set(char, code);
    };
    
    for (let b = 0x00; b <= 0x7F; b++) add(b, [b]);
    for (let b = 0xA1; b <= 0xDF; b++) add(b, [b]);
    for (let lead = 0x81; lead <= 0xFC; lead++) {
        if (lead >= 0xA0 && lead <= 0xDF) continue;
        if (lead === 0xED || lead === 0xEE) continue; // FA〜FCと重複するNEC選定IBM拡張文字
        for (let trail = 0x40; trail <= 0xFC; trail++) {
            if (trail !== 0x7F) add((lead << 8) | trail, [lead, trail]);
        }
    }
    return map;
}
