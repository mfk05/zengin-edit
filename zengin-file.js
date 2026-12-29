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

// ヘッダーレコードのパース
function parseHeaderRecord(line) {
    return {
        dataType: line.substr(0, 1),
        typeCode: line.substr(1, 2),
        codeType: line.substr(3, 1),
        companyCode: line.substr(4, 10),
        companyName: line.substr(14, 40).trim(),
        transferDate: line.substr(54, 4),
        bankCode: line.substr(58, 4),
        bankName: line.substr(62, 15).trim(),
        branchCode: line.substr(77, 3),
        branchName: line.substr(80, 15).trim(),
        depositType: line.substr(95, 1),
        accountNumber: line.substr(96, 7),
        dummy: line.substr(103, 17)
    };
}

// データレコードのパース
function parseDataRecord(line) {
    return {
        dataType: line.substr(0, 1),
        bankCode: line.substr(1, 4),
        bankName: line.substr(5, 15).trim(),
        branchCode: line.substr(20, 3),
        branchName: line.substr(23, 15).trim(),
        clearingHouseCode: line.substr(38, 4),
        depositType: line.substr(42, 1),
        accountNumber: line.substr(43, 7),
        recipientName: line.substr(50, 30).trim(),
        amount: line.substr(80, 10),
        newCode: line.substr(90, 1),
        customerCode1: line.substr(91, 10),
        customerCode2: line.substr(101, 10),
        transferType: line.substr(111, 1),
        ediFlag: line.substr(112, 1),
        dummy: line.substr(113, 7)
    };
}

// トレーラレコードのパース
function parseTrailerRecord(line) {
    return {
        dataType: line.substr(0, 1),
        totalCount: line.substr(1, 6),
        totalAmount: line.substr(7, 12),
        dummy: line.substr(19, 101)
    };
}

// ヘッダーレコードフォーマット
function formatHeaderRecord(header) {
    let record = '';
    record += header.dataType;
    record += header.typeCode;
    record += header.codeType;
    record += header.companyCode;
    record += padRight(header.companyName, 40);
    record += header.transferDate;
    record += header.bankCode;
    record += padRight(header.bankName, 15);
    record += header.branchCode;
    record += padRight(header.branchName, 15);
    record += header.depositType || '0';
    record += (header.accountNumber || '0000000').padStart(7, '0');
    record += ' '.repeat(17);
    return record;
}

// データレコードフォーマット
function formatDataRecord(record) {
    let line = '';
    line += record.dataType;
    line += record.bankCode.padStart(4, '0');
    line += padRight(record.bankName, 15);
    line += record.branchCode.padStart(3, '0');
    line += padRight(record.branchName, 15);
    line += (record.clearingHouseCode || '0000').padStart(4, '0');
    line += record.depositType;
    line += record.accountNumber.padStart(7, '0');
    line += padRight(record.recipientName, 30);
    line += record.amount.padStart(10, '0');
    line += record.newCode || '0';
    line += (record.customerCode1 || '').padStart(10, '0');
    line += (record.customerCode2 || '').padStart(10, '0');
    line += record.transferType || '7';
    line += record.ediFlag || ' ';
    line += ' '.repeat(7);
    return line;
}

// トレーラレコードフォーマット
function formatTrailerRecord(trailer) {
    let record = '';
    record += trailer.dataType;
    record += trailer.totalCount.padStart(6, '0');
    record += trailer.totalAmount.padStart(12, '0');
    record += ' '.repeat(101);
    return record;
}

// 右側スペース埋め
function padRight(str, length) {
    if (!str) str = '';
    if (str.length > length) {
        return str.substr(0, length);
    }
    return str + ' '.repeat(length - str.length);
}

// 金額の先頭の0を除く（数字以外を含む場合はそのまま返す）
function stripAmount(amount) {
    return /^\d+$/.test(amount) ? amount.replace(/^0+(?=\d)/, '') : amount;
}

// 金額の表示形式（カンマ区切り）
function formatAmount(amount) {
    return stripAmount(amount).replace(/^\d+$/, digits => digits.replace(/\B(?=(\d{3})+$)/g, ','));
}

// 入力された金額（全角数字・カンマ・円記号を含む）を10桁の0埋めにする。金額でなければnullを返す
function normalizeAmount(text) {
    const digits = stripAmount(text.normalize('NFKC').replace(/[,、\s¥\\円]/g, ''));
    return /^\d{1,10}$/.test(digits) ? digits.padStart(10, '0') : null;
}

// 同じ口座（銀行・支店・預金種目・口座番号）への振込が複数ある明細を探す
function findDuplicateAccounts(records) {
    const groups = new Map();
    records.forEach((record, index) => {
        const valid = /^\d{4}$/.test(record.bankCode) && /^\d{3}$/.test(record.branchCode) &&
            /^\d{1,7}$/.test(record.accountNumber) && parseInt(record.accountNumber, 10) !== 0 &&
            /^\d{1,10}$/.test(record.amount);
        if (!valid) return;
        
        const key = [record.bankCode, record.branchCode, record.depositType, record.accountNumber.padStart(7, '0')].join('_');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ record, number: index + 1 });
    });
    
    return [...groups.values()].filter(items => items.length > 1).map(items => {
        const amounts = items.map(item => parseInt(item.record.amount, 10));
        const total = amounts.reduce((sum, amount) => sum + amount, 0);
        const differs = field => new Set(items.map(item => item.record[field])).size > 1;
        return {
            items,
            total,
            hasSameAmount: new Set(amounts).size < amounts.length,
            nameDiffers: differs('recipientName'),
            codeDiffers: differs('customerCode1') || differs('customerCode2'),
            tooLarge: total > 9999999999
        };
    });
}

// 確認なしでまとめて合算してよい組か
function isSimpleMerge(group) {
    return !group.hasSameAmount && !group.nameDiffers && !group.codeDiffers && !group.tooLarge;
}

// 先頭の明細に金額をまとめ、残りの明細を除いた一覧を返す
function mergeDuplicateGroup(records, group) {
    const [first, ...rest] = group.items.map(item => item.record);
    first.amount = group.total.toString().padStart(10, '0');
    return records.filter(record => !rest.includes(record));
}

// 同じ口座への振込の警告と合算ボタンを表示する
function appendDuplicateItems(container, records, onMerged) {
    const groups = findDuplicateAccounts(records);
    const yen = amount => `¥${amount.toLocaleString()}`;
    const addItem = (text, buttonLabel, onClick) => {
        const item = document.createElement('div');
        item.className = 'validation-item warning';
        item.textContent = text;
        if (buttonLabel) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn-warning merge-button';
            button.textContent = buttonLabel;
            button.style.cssText = 'display: block; margin-top: 8px;';
            button.onclick = onClick;
            item.appendChild(button);
        }
        container.appendChild(item);
    };
    
    const simpleGroups = groups.filter(isSimpleMerge);
    if (simpleGroups.length > 1) {
        addItem(`金額の異なる同じ口座への振込が${simpleGroups.length}組あります。`, `${simpleGroups.length}組をまとめて合算`, () => {
            if (!confirm(`${simpleGroups.length}組の振込を、口座ごとに1件へ合算しますか？`)) return;
            onMerged(simpleGroups.reduce(mergeDuplicateGroup, records));
        });
    }
    
    groups.forEach(group => {
        const list = group.items.map(({ record, number }) => `No.${number} ${yen(parseInt(record.amount, 10))}`).join('、');
        const name = group.items[0].record.recipientName;
        const notes = [];
        if (group.hasSameAmount) notes.push('同じ金額の振込が含まれています。二重振込でないか確認してください。');
        if (group.nameDiffers) notes.push(`受取人名が一致していません（${group.items.map(item => item.record.recipientName).join('、')}）。`);
        if (group.codeDiffers) notes.push('顧客コードが異なります。合算すると先頭の明細の顧客コードだけが残ります。');
        if (group.tooLarge) notes.push('合計が10桁を超えるため合算できません。');
        
        const title = group.hasSameAmount ? '二重振込の可能性' : '同じ口座への振込';
        const text = `警告: ${title}: ${name}（${list}）${notes.join('')}`;
        addItem(text, group.tooLarge ? null : `${yen(group.total)}に合算`, () => {
            const message = [`${name}への${group.items.length}件を1件（${yen(group.total)}）に合算しますか？`, list, ...notes].join('\n');
            if (confirm(message)) onMerged(mergeDuplicateGroup(records, group));
        });
    });
    return groups.length;
}
