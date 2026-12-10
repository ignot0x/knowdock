/**
 * Undo/Redo mit Gruppierung: aufeinanderfolgende Tipp- bzw. Lösch-Aktionen derselben Art werden
 * zusammengefasst, solange sie zusammenhängend sind und weniger als `groupDelay` ms auseinander liegen.
 */
import { Pos, Sel, endOf, eqPos } from './doc';

export interface Change {
  from: Pos;
  removed: string;
  inserted: string;
}

/** 'type' = Tippen, 'del' = Rückschritt/Entfernen, sonst nicht gruppierbar */
export type EditKind = 'type' | 'del' | 'other';

export interface Entry {
  changes: Change[];
  selBefore: Sel;
  selAfter: Sel;
  kind: EditKind;
  time: number;
}

function cloneSel(s: Sel): Sel {
  return { anchor: { ...s.anchor }, head: { ...s.head } };
}

export class History {
  undoStack: Entry[] = [];
  redoStack: Entry[] = [];
  groupDelay = 1000;
  limit = 1000;
  private open = false;

  /** Nächste Aktion startet eine neue Gruppe (z.B. nach Cursor-Bewegung). */
  breakGroup(): void {
    this.open = false;
  }

  record(changes: Change[], selBefore: Sel, selAfter: Sel, kind: EditKind, now: number): void {
    if (!changes.length) return;
    this.redoStack.length = 0;
    const last = this.undoStack[this.undoStack.length - 1];
    if (this.open && last && kind !== 'other' && last.kind === kind && now - last.time < this.groupDelay &&
        changes.length === 1 && last.changes.length >= 1) {
      const prev = last.changes[last.changes.length - 1];
      const ch = changes[0];
      let merge = false;
      if (kind === 'type') {
        // direkt hinter dem vorherigen Einfügen weitergetippt; Wortgrenze (Leerzeichen nach Wort) bricht nicht
        merge = eqPos(endOf(prev.from, prev.inserted), ch.from) && ch.removed === '' && !ch.inserted.includes('\n');
      } else if (kind === 'del') {
        // Rückschritt: neues Ende == vorheriger Anfang; Entf: gleiche Position
        merge = ch.inserted === '' && (eqPos(endOf(ch.from, ch.removed), prev.from) || eqPos(ch.from, prev.from));
      }
      if (merge) {
        if (kind === 'type') prev.inserted += ch.inserted;
        else if (eqPos(ch.from, prev.from)) prev.removed += ch.removed;
        else { prev.removed = ch.removed + prev.removed; prev.from = ch.from; }
        last.selAfter = cloneSel(selAfter);
        last.time = now;
        return;
      }
    }
    this.undoStack.push({ changes: changes.slice(), selBefore: cloneSel(selBefore), selAfter: cloneSel(selAfter), kind, time: now });
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.open = kind !== 'other';
  }

  popUndo(): Entry | null {
    const e = this.undoStack.pop() ?? null;
    if (e) this.redoStack.push(e);
    this.open = false;
    return e;
  }

  popRedo(): Entry | null {
    const e = this.redoStack.pop() ?? null;
    if (e) this.undoStack.push(e);
    this.open = false;
    return e;
  }

  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.open = false;
  }
}
