import { describe, expect, it } from '@gjsify/unit';

import {
  descriptionsOf,
  isImageName,
  mergePicked,
  pasteKind,
  ReadGate,
  pastedImageName,
  pickedNames,
  type PickedFile,
} from '../../../src/window/composer-files-model.ts';

const file = (path: string): PickedFile => ({
  path,
  name: path.split('/').pop()!,
  size: 1,
  temporary: false,
});

export default async () => {
  await describe('composer files', async () => {
    await it('adds a path only once', async () => {
      const first = mergePicked([], [file('/a/one.txt'), file('/a/one.txt')]);
      expect(first.files.length).toBe(1);
      const again = mergePicked(first.files, [file('/a/one.txt'), file('/a/two.txt')]);
      expect(again.files.map((f) => f.name).join(',')).toBe('one.txt,two.txt');
      expect(again.skipped).toBe(0);
    });

    await it('stops at the limit and counts what it left out', async () => {
      const got = mergePicked([file('/a/1')], [file('/a/2'), file('/a/3'), file('/a/4')], 2);
      expect(got.files.length).toBe(2);
      expect(got.skipped).toBe(2);
    });

    await it('names a pasted picture by its time', async () => {
      expect(pastedImageName(new Date(2026, 10, 8, 9, 5, 3))).toBe('pasted-image-2026-11-08-090503.png');
    });

    await it('lists names for a message without text', async () => {
      expect(pickedNames([file('/a/x.png'), file('/b/y.pdf')])).toBe('x.png, y.pdf');
    });

    await it('attaches copied files, and a picture only when no text came with it', async () => {
      expect(pasteKind({ files: true, picture: false, text: true })).toBe('files');
      expect(pasteKind({ files: false, picture: true, text: false })).toBe('picture');
      expect(pasteKind({ files: false, picture: true, text: true })).toBe(null);
      expect(pasteKind({ files: false, picture: false, text: true })).toBe(null);
    });

    await it('shows a thumbnail only for a name that looks like a picture', async () => {
      expect(isImageName('pasted-image-2026-12-15-101500.png')).toBe(true);
      expect(isImageName('Foto.JPG')).toBe(true);
      expect(isImageName('plan.pdf')).toBe(false);
      expect(isImageName('png')).toBe(false);
    });

    await it('lets a send go at once when no picture is being read', async () => {
      const gate = new ReadGate();
      let sent = 0;
      expect(gate.afterReading(() => sent++)).toBe(false);
      expect(sent).toBe(1);
    });

    await it('holds a send until the read has attached its picture', async () => {
      const gate = new ReadGate();
      const order: string[] = [];
      const ticket = gate.begin();
      expect(gate.afterReading(() => order.push('send'))).toBe(true);
      expect(gate.holding).toBe(true);
      expect(gate.end(ticket, () => order.push('attach'))).toBe(true);
      expect(order.join(',')).toBe('attach,send');
      expect(gate.holding).toBe(false);
    });

    await it('waits for the last of several reads', async () => {
      const gate = new ReadGate();
      let sent = 0;
      const a = gate.begin();
      const b = gate.begin();
      gate.afterReading(() => sent++);
      gate.end(a, () => {});
      expect(sent).toBe(0);
      gate.end(b, () => {});
      expect(sent).toBe(1);
    });

    await it('names only the files that have a description', async () => {
      expect(descriptionsOf([file('/a.png')])).toBe(undefined);
      expect(descriptionsOf([file('/a.png'), { ...file('/b.png'), description: 'A heron' }])).toStrictEqual({
        '/b.png': 'A heron',
      });
    });

    await it('sends without the picture when the wait runs out, and drops it when it arrives', async () => {
      const gate = new ReadGate();
      let sent = 0;
      let attached = 0;
      const ticket = gate.begin();
      gate.afterReading(() => sent++);
      expect(gate.expire()).toBe(true);
      expect(sent).toBe(1);
      expect(gate.end(ticket, () => attached++)).toBe(false);
      expect(attached).toBe(0);
      expect(gate.expire()).toBe(false);
    });

    await it('drops a read and a waiting send when the draft is cleared', async () => {
      const gate = new ReadGate();
      let sent = 0;
      let attached = 0;
      const ticket = gate.begin();
      gate.afterReading(() => sent++);
      gate.abandon();
      expect(gate.end(ticket, () => attached++)).toBe(false);
      expect(sent).toBe(0);
      expect(attached).toBe(0);
      const next = gate.begin();
      expect(gate.end(next, () => attached++)).toBe(true);
      expect(attached).toBe(1);
    });
  });
};
