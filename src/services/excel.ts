import ExcelJS from 'exceljs';
import crypto from 'node:crypto';
import path from 'path';
import fs from 'fs/promises';
import { DeduplicationResult } from '../types.js';
import { config } from '../config.js';

const MAX_HYPERLINKS_PER_SHEET = 65000;
const MAX_HYPERLINK_LENGTH = 2000;

/**
 * Удаляет невалидные управляющие символы XML 1.0 (Defect 5.5), одиночные суррогаты,
 * non-characters (\uFFFE/\uFFFF) и экранирует формульные инъекции Excel (CWE-1236, Defect 5.1)
 */
export function sanitizeCellValue(val: any): any {
  if (typeof val !== 'string') return val;
  // 1. Фильтруем запрещенные символы XML 1.0, \uFFFE/\uFFFF и одиночные UTF-16 суррогаты
  let cleaned = val
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFE\uFFFF]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
  // 2. Защита от CSV/Excel formula injection (CWE-1236)
  if (/^[=+\-@\t\r]/.test(cleaned)) {
    cleaned = "'" + cleaned;
  }
  return cleaned;
}

/**
 * Безопасное усечение строки с учетом UTF-16 суррогатных пар (не разрывает 0xD800..0xDBFF)
 */
export function truncateForExcel(text: string, maxLen: number = 32700): string {
  if (typeof text !== 'string') return '';
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function prepareCellText(val: unknown): string {
  const str = typeof val === 'string' ? val : String(val ?? '');
  return truncateForExcel(sanitizeCellValue(str));
}

function formatDateMsk(date: Date | unknown): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    return '—';
  }
  return date.toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow',
  });
}

export class ExcelService {
  public sanitizeCellValue(val: any): any {
    return sanitizeCellValue(val);
  }

  public truncateForExcel(text: string, maxLen: number = 32700): string {
    return truncateForExcel(text, maxLen);
  }

  /**
   * Генерирует стилизованный Excel-файл (.xlsx) с двумя листами в потоковом режиме:
   * 1. Участники с присвоенными номерами
   * 2. Исключенные дубликаты / нарушители / не прошедшие по словам
   */
  public async generateReport(result: DeduplicationResult, postUrl: string): Promise<string> {
    const outputDir = config.downloadsDir;
    await fs.mkdir(outputDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const sanitizedDomain = (
      postUrl
        .replace(/^https?:\/\//, '')
        .split('/')[0]
        .replace(/[^a-zA-Z0-9]/g, '_') || 'unknown'
    ).slice(0, 64);
    const randomSuffix = crypto.randomBytes(3).toString('hex');
    const filePath = path.join(
      outputDir,
      `giveaway_${sanitizedDomain}_${timestamp}_${randomSuffix}.xlsx`
    );

    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
      filename: filePath,
      useStyles: true,
      useSharedStrings: false,
    });
    workbook.creator = 'Giveaway Contest Bot';
    workbook.created = new Date();

    const writerStream = (workbook as any).stream as
      | (NodeJS.EventEmitter & { closed?: boolean; destroy?: () => void })
      | undefined;
    const zipStream = (workbook as any).zip as
      | (NodeJS.EventEmitter & { abort?: () => void })
      | undefined;
    let streamError: Error | null = null;
    writerStream?.on('error', (streamErr: Error) => {
      if (!streamError) streamError = streamErr;
    });
    zipStream?.on('error', (zipErr: Error) => {
      if (!streamError) streamError = zipErr;
    });

    try {
      // ==========================================
      // ЛИСТ 1: УЧАСТНИКИ РОЗЫГРЫША
      // ==========================================
      let sheetTitle = 'Участники розыгрыша';
      if (result.keywordFilter && result.keywordFilter.length > 0) {
        const wordsPreview = result.keywordFilter.slice(0, 2).join(', ');
        sheetTitle = `Участники (${wordsPreview}${result.keywordFilter.length > 2 ? '...' : ''})`;
      }

      // Санитизация имени листа: удаляем запрещенные XML 1.0 управляющие символы,
      // символы Excel \ / ? * [ ] : (Defect 5.2) и ведущие/конечные апострофы '
      sheetTitle = sheetTitle
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
        .replace(/[\\/?*:[\]]/g, '_')
        .replace(/^'+|'+$/g, '')
        .trim();

      // Лимит длины названия листа в Excel — 31 символ
      if (sheetTitle.length > 31) {
        sheetTitle = truncateForExcel(sheetTitle, 28).replace(/^'+|'+$/g, '') + '...';
      }
      if (!sheetTitle) {
        sheetTitle = 'Участники';
      }

      const sheetParticipants = workbook.addWorksheet(sheetTitle, {
        views: [{ state: 'frozen', ySplit: 1 }],
        properties: { tabColor: { argb: 'FF107C41' } }, // Зеленый цвет вкладки Excel
      });

      sheetParticipants.columns = [
        { header: '№ п/п', key: 'number', width: 10 },
        { header: 'Имя / Никнейм', key: 'username', width: 25 },
        { header: 'Ссылка на профиль', key: 'profileUrl', width: 35 },
        { header: 'Текст комментария', key: 'commentText', width: 55 },
        { header: 'Дата и время', key: 'createdAt', width: 22 },
      ];

      // Оформление шапки Листа 1
      const headerRow1 = sheetParticipants.getRow(1);
      headerRow1.height = 28;
      headerRow1.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FF107C41' },
        };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = {
          top: { style: 'thin' },
          left: { style: 'thin' },
          bottom: { style: 'medium' },
          right: { style: 'thin' },
        };
      });
      headerRow1.commit();

      // Заполнение данными Листа 1
      let sheet1Hyperlinks = 0;
      for (const participant of result.participants) {
        const rawUrl = typeof participant.profileUrl === 'string' ? participant.profileUrl : '';
        const cleanUrl = rawUrl.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim();
        const isHttpUrl = /^https?:\/\//i.test(cleanUrl);
        const canAddHyperlink =
          isHttpUrl &&
          cleanUrl.length > 0 &&
          cleanUrl.length <= MAX_HYPERLINK_LENGTH &&
          sheet1Hyperlinks < MAX_HYPERLINKS_PER_SHEET;

        const row = sheetParticipants.addRow({
          number: participant.number,
          username: prepareCellText(participant.username),
          profileUrl: canAddHyperlink
            ? {
                text: truncateForExcel(cleanUrl),
                hyperlink: cleanUrl,
              }
            : cleanUrl
              ? prepareCellText(cleanUrl)
              : '—',
          commentText: prepareCellText(participant.commentText),
          createdAt: formatDateMsk(participant.createdAt),
        });

        row.height = 22;
        row.alignment = { vertical: 'middle' };

        row.getCell('number').alignment = { vertical: 'middle', horizontal: 'center' };
        row.getCell('createdAt').alignment = { vertical: 'middle', horizontal: 'center' };

        if (canAddHyperlink) {
          sheet1Hyperlinks++;
          row.getCell('profileUrl').font = { color: { argb: 'FF0066CC' }, underline: true };
        }

        row.eachCell((cell) => {
          cell.border = {
            top: { style: 'thin', color: { argb: 'FFE0E0E0' } },
            bottom: { style: 'thin', color: { argb: 'FFE0E0E0' } },
            left: { style: 'thin', color: { argb: 'FFE0E0E0' } },
            right: { style: 'thin', color: { argb: 'FFE0E0E0' } },
          };
        });

        row.commit();
      }
      (sheetParticipants as any).commit?.();

      // ==========================================
      // ЛИСТ 2: ИСКЛЮЧЕННЫЕ ДУБЛИКАТЫ И СПАМ
      // ==========================================
      const sheetDuplicates = workbook.addWorksheet('Исключенные повторы', {
        views: [{ state: 'frozen', ySplit: 1 }],
        properties: { tabColor: { argb: 'FFD83B01' } },
      });

      sheetDuplicates.columns = [
        { header: '№', key: 'idx', width: 8 },
        { header: 'Имя / Никнейм', key: 'username', width: 25 },
        { header: 'Ссылка на профиль', key: 'profileUrl', width: 35 },
        { header: 'Всего коммент.', key: 'total', width: 15 },
        { header: 'Причина отсева', key: 'reason', width: 45 },
        { header: 'Тексты комментариев', key: 'commentsHistory', width: 60 },
      ];

      const headerRow2 = sheetDuplicates.getRow(1);
      headerRow2.height = 28;
      headerRow2.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFD83B01' },
        };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = {
          top: { style: 'thin' },
          left: { style: 'thin' },
          bottom: { style: 'medium' },
          right: { style: 'thin' },
        };
      });
      headerRow2.commit();

      let dupIndex = 1;
      let sheet2Hyperlinks = 0;
      for (const dup of result.duplicates) {
        const history = dup.comments
          .map((c, i) => `[${i + 1}] (${formatDateMsk(c.createdAt)}) ${c.text ?? ''}`)
          .join(' | ');
        const rawUrl = typeof dup.profileUrl === 'string' ? dup.profileUrl : '';
        const cleanUrl = rawUrl.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim();
        const isHttpUrl = /^https?:\/\//i.test(cleanUrl);
        const canAddHyperlink =
          isHttpUrl &&
          cleanUrl.length > 0 &&
          cleanUrl.length <= MAX_HYPERLINK_LENGTH &&
          sheet2Hyperlinks < MAX_HYPERLINKS_PER_SHEET;

        const row = sheetDuplicates.addRow({
          idx: dupIndex++,
          username: prepareCellText(dup.username),
          profileUrl: canAddHyperlink
            ? {
                text: truncateForExcel(cleanUrl),
                hyperlink: cleanUrl,
              }
            : cleanUrl
              ? prepareCellText(cleanUrl)
              : '—',
          total: dup.totalComments,
          reason: prepareCellText(dup.reason),
          commentsHistory: prepareCellText(history),
        });

        row.height = 22;
        row.alignment = { vertical: 'middle' };
        row.getCell('idx').alignment = { vertical: 'middle', horizontal: 'center' };
        row.getCell('total').alignment = { vertical: 'middle', horizontal: 'center' };

        if (canAddHyperlink) {
          sheet2Hyperlinks++;
          row.getCell('profileUrl').font = { color: { argb: 'FF0066CC' }, underline: true };
        }

        row.eachCell((cell) => {
          cell.border = {
            top: { style: 'thin', color: { argb: 'FFE0E0E0' } },
            bottom: { style: 'thin', color: { argb: 'FFE0E0E0' } },
            left: { style: 'thin', color: { argb: 'FFE0E0E0' } },
            right: { style: 'thin', color: { argb: 'FFE0E0E0' } },
          };
        });

        row.commit();
      }
      (sheetDuplicates as any).commit?.();

      if (streamError) throw streamError;
      await workbook.commit();
      if (streamError) throw streamError;
      return filePath;
    } catch (err) {
      try {
        zipStream?.abort?.();
      } catch {}
      try {
        if (writerStream && !writerStream.closed) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 200);
            writerStream.once('close', () => {
              clearTimeout(timer);
              resolve();
            });
            writerStream.destroy?.();
          });
        }
      } catch {}
      await fs.unlink(filePath).catch(() => {});
      throw err;
    }
  }
}

export const excelService = new ExcelService();
