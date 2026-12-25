const sharp: typeof import('sharp').default = require('sharp');
import { PDFDocument, PDFDict, PDFName, PDFStream } from 'pdf-lib';
import { ensure, Refusal } from './core';

export async function checkedAttachment(bytes: Buffer) {
  ensure(bytes.length > 0 && bytes.length <= 2097152, '附件过大或为空', 400);
  try {
    if (bytes.subarray(0, 5).toString() === '%PDF-') {
      ensure(/%%EOF\s*$/.test(bytes.subarray(-128).toString('latin1')), 'PDF 不完整', 400);
      const pdf = await PDFDocument.load(bytes, { throwOnInvalidObject: true, updateMetadata: false });
      ensure(
        !pdf.isEncrypted && pdf.getPageCount() > 0 && pdf.getPageCount() <= 100,
        'PDF 页数或加密状态不符合要求',
        400,
      );
      const visited = new Set<object>();
      const inspect = (v: unknown) => {
        if (!v || typeof v !== 'object' || visited.has(v)) return;
        visited.add(v);
        if (v instanceof PDFStream) inspect(v.dict);
        if (v instanceof PDFName)
          ensure(
            ![
              'JS',
              'JavaScript',
              'OpenAction',
              'AA',
              'Launch',
              'RichMedia',
              'EmbeddedFiles',
              'EmbeddedFile',
              'Filespec',
              'XFA',
              'AcroForm',
              'URI',
              'GoToR',
              'SubmitForm',
              'ImportData',
              'Sound',
              'Movie',
              'Rendition',
            ].includes(v.decodeText()),
            'PDF 含有活动内容或内嵌文件',
            400,
          );
        if (v instanceof PDFDict)
          for (const [key, value] of v.entries()) {
            inspect(key);
            inspect(value);
          }
        if ('asArray' in v && typeof v.asArray === 'function')
          for (const child of v.asArray()) inspect(child);
      };
      for (const [, obj] of pdf.context.enumerateIndirectObjects()) inspect(obj);
      const content = Buffer.from(await pdf.save({ useObjectStreams: false }));
      ensure(content.length <= 2097152, '转换后附件过大', 400);
      return { mime: 'application/pdf', content };
    }
    const img = sharp(bytes, { failOn: 'warning', limitInputPixels: 16000000 });
    const meta = await img.metadata();
    ensure(
      ['png', 'jpeg'].includes(meta.format) && (!meta.pages || meta.pages === 1),
      '仅接受单页 PNG、JPEG 或静态 PDF',
      400,
    );
    const content = await img.rotate().toBuffer();
    ensure(content.length <= 2097152, '转换后附件过大', 400);
    return { mime: 'image/' + meta.format, content };
  } catch (e) {
    if (e instanceof Refusal) throw e;
    throw new Refusal('附件内容损坏或不可安全解析', 400);
  }
}
