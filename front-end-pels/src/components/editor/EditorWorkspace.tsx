// src/components/editor/EditorWorkspace.tsx
import React, {
  useState,
  useEffect,
  useRef,
  useImperativeHandle,
  forwardRef,
} from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist/types/src/pdf';
import workerSrc from 'pdfjs-dist/build/pdf.worker.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import { Rnd } from 'react-rnd';
import { saveAs } from 'file-saver';
import { safeUUID } from '../../lib/safeUuid';

import { detectGlyphBoxesInPdf } from '../../lib/pdfGlyphBoxDetector';
import { detectProcedureNumberBoxes } from '../../lib/pdfTextPatternBoxDetector';
import { BASE_PAGE_WIDTH, BASE_PAGE_HEIGHT } from '../../constants/pageSize';
import axios from 'axios';
import { devLog, devWarn } from '../../utils/devConsole';

// -----------------------------------------------------------------------------
// 타입 정의
// -----------------------------------------------------------------------------

export type OverlayType =
  // textbox
  | 'textbox'
  | 'textbox_ml'
  | 'textbox_multiline'
  | 'textbox_num'
  | 'textbox_unusing'
  | 'textbox_name'
  | 'textbox_verifier'

  // checkbox
  | 'checkbox'

  // circleslash
  | 'circleslash'

  // calendar
  | 'calendar'

  // signature
  | 'signature_worker'
  | 'signature_verifier'

  // etc
  | 'satisfactionbox'
  | 'button_o'
  | 'button_ox'
  | 'button_oxr'
  | 'button_oxt'
  | 'button_oxtr'
  | 'movetopage'
  | 'formdrawing';

export type MajorOverlayType =
  | 'textbox'
  | 'checkbox'
  | 'circleslash'
  | 'calendar'
  | 'signature'
  | 'button'
  | 'etc';

const OVERLAY_MAJOR_MAP: Record<OverlayType, MajorOverlayType> = {
  textbox: 'textbox',
  textbox_ml: 'textbox',
  textbox_multiline: 'textbox',
  textbox_num: 'textbox',
  textbox_unusing: 'textbox',
  textbox_name: 'textbox',
  textbox_verifier: 'textbox',
  checkbox: 'checkbox',
  circleslash: 'circleslash',
  calendar: 'calendar',
  signature_worker: 'signature',
  signature_verifier: 'signature',
  satisfactionbox: 'etc',
  button_o: 'button',
  button_ox: 'button',
  button_oxr: 'button',
  button_oxt: 'button',
  button_oxtr: 'button',
  movetopage: 'button',
  formdrawing: 'button',
};

const getMajorType = (type: OverlayType) => OVERLAY_MAJOR_MAP[type];

const OVERLAY_PREVIEW_MAJOR: Record<
  MajorOverlayType,
  { defaultLabel: string }
> = {
  textbox: { defaultLabel: '텍스트' },
  checkbox: { defaultLabel: '체크박스' },
  circleslash: { defaultLabel: '써클앤슬래시' },
  calendar: { defaultLabel: '날짜' },
  signature: { defaultLabel: '서명' },
  button: { defaultLabel: '버튼' },
  etc: { defaultLabel: '' },
};

const getSaveComponentMeta = (type: OverlayType, option?: string) => {
  if (type === 'calendar') {
    return { type: 'calendar', option: option || 'yyyy-MM-dd' };
  }

  return { type };
};

const getEditorOverlayType = (type: string): OverlayType => {
  if (type === 'calendar') return 'calendar';

  return type as OverlayType;
};

export interface OverlayItem {
  uid: string;
  id: string;
  id_key?: string;
  checked_value?: string;
  checked_value_source_id?: string;
  title: string;
  type: OverlayType;
  option?: string;
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
  pageId: string;
  value?: string;
}

export interface PageItem {
  pageId: string;
  logicalPageIndex: number; // 내부 순서 (ID/채번 기준)
  pdfPageNo: number; // -1 가능
  constraintPageNo: number; // rule 매칭용 고유키
  width: number;
  height: number;

  basePageId?: string; // 복사 원본
  pageLabel?: string; // UI 표시용
}
type RenderTaskType = { promise: Promise<unknown>; cancel: () => void };

const FIXED_W = BASE_PAGE_WIDTH;
const FIXED_H = BASE_PAGE_HEIGHT;

const isSquareType = (t: OverlayType) =>
  t === 'circleslash' || t === 'checkbox';
// t === 'circleslash' || t === 'checkbox' || t === 'button_o';

//페이지 이동
const ENABLE_ARROW_PAGE_NAVIGATION = true;

const OVERLAY_PREVIEW: Partial<
  Record<OverlayType, { label?: string; icon?: string; multiline?: boolean }>
> = {
  textbox: { label: '텍스트' },
  // textbox_multiline: { label: '텍스트\n(멀티라인)', multiline: true },
  textbox_multiline: { label: '텍스트(멀티라인)' },
  textbox_num: { label: '숫자' },
  textbox_name: { label: '수행자 이름' },
  textbox_verifier: { label: '확인자 이름' },

  calendar: { icon: '📅', label: '날짜' },

  signature_worker: { label: '수행자 서명' },
  signature_verifier: { label: '확인자 서명' },

  satisfactionbox: { label: '만족/불만족' },

  button_o: { label: '공란/O' },
  button_ox: { label: 'O/X' },
  button_oxr: { label: 'O/X/□' },
  button_oxt: { label: 'O/X/△' },
  button_oxtr: { label: 'O/X/△/□' },
  movetopage: { label: '페이지 이동' },
  formdrawing: { label: '도면조회' },
};

const CALENDAR_OPTIONS = {
  date: {
    option: 'yyyy-MM-dd',
    icon: '📅',
    label: '날짜',
    wPct: 0.26,
    hPct: 0.04,
  },
  dateY2: {
    option: 'yy-MM-dd',
    icon: '📅',
    label: '날짜(년도2)',
    wPct: 0.22,
    hPct: 0.04,
  },
  datetime: {
    option: 'yyyy-MM-dd HH:mm',
    icon: '📅🕐',
    label: '날짜 + 시간',
    wPct: 0.26,
    hPct: 0.04,
  },
  monthDay: {
    option: 'MM-dd',
    icon: '📅',
    label: '월/일',
    wPct: 0.16,
    hPct: 0.04,
  },
  time: {
    option: 'HH:mm',
    icon: '🕐',
    label: '시간',
    wPct: 0.18,
    hPct: 0.04,
  },
  timeSeconds: {
    option: 'HH:mm:ss',
    icon: '🕰️',
    label: '시분초',
    wPct: 0.2,
    hPct: 0.04,
  },
  minuteSeconds: {
    option: 'mm:ss',
    icon: '⏱️',
    label: '분초',
    wPct: 0.18,
    hPct: 0.04,
  },
} as const;

const getCalendarPreview = (option?: string) => {
  const item = Object.values(CALENDAR_OPTIONS).find(v => v.option === option);

  return item ?? CALENDAR_OPTIONS.date;
};

function getPageFit(
  viewportW: number,
  viewportH: number,
  BW: number = FIXED_W,
  BH: number = FIXED_H
) {
  const s = Math.min(BW / viewportW, BH / viewportH);
  const drawW = viewportW * s;
  const drawH = viewportH * s;
  return { s, drawW, drawH };
}

function normalizePdfRotation(rotation?: number | null) {
  const r = (((Number(rotation) || 0) % 360) + 360) % 360;

  // 특정 PDF가 /Rotate 180으로 들어와 위아래가 뒤집혀 보이는 경우 보정
  if (r === 180) return 0;

  return r;
}

function resetCanvas(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
) {
  canvas.width = Math.max(1, Math.floor(width));
  canvas.height = Math.max(1, Math.floor(height));

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
}

function getNextConstraintPageNo(items: PageItem[]) {
  if (items.length === 0) return 1;
  return Math.max(...items.map(p => Number(p.constraintPageNo) || 0)) + 1;
}

// -----------------------------------------------------------------------------
// 에디터 전용 Props / Handle
// -----------------------------------------------------------------------------

export interface EditorWorkspaceProps {
  activeIdKeyOverlayUid?: string | null;
  onPageInfoChange?: (info: {
    currentPage: number;
    totalPages: number;
  }) => void;
  docId?: string;
  isOverlayVisible?: boolean;
  scale?: number;

  sourceMode?: string;
  docKey?: string;
  onChangeDocKey?: (next: string) => void;

  // 우클릭 시 constraint 편집 패널 열기용 콜백
  onOpenConstraintEditor?: (payload: {
    constraintPageNo: number;
    overlays: OverlayItem[];
    rightClickedUid: string;
  }) => void;

  // PDF 위 component 더블클릭 시 Rule JSON 편집기에 ID 삽입용
  onDoubleClickOverlayId?: (id: string) => void;

  // component 삭제/초기화 시 Rule 정리용 콜백
  onDeleteOverlayIds?: (
    ids: string[],
    options?: {
      clearAll?: boolean;
      clearPage?: boolean;
      constraintPageNo?: number;
    }
  ) => void;

  selectedCategory?: MajorOverlayType | null;

  selectedTool?: OverlayType | undefined;
  constraints?: any;
  onPdfLoadedChange?: (loaded: boolean) => void;

  onCopyPageResult?: (info: {
    fromConstraintPageNo: number;
    toConstraintPageNo: number;
    idMap: Record<string, string>;
  }) => void;

  onPasteComponentRules?: (info: { sourcePageNo: number; targetPageNo: number; idMap: Record<string, string>; rules: any[]; sourceIds: string[] }) => { pageNo: number; rules: any[] } | null;
  onPasteRulesHistory?: (entry: { pageNo: number; rules: any[] }, action: 'undo' | 'redo') => void;

  // Ctrl + 방향키 이동으로 페이지 경계를 넘긴 컴포넌트의 Rule 소속 동기화
  onOverlayPageMoves?: (
    moves: Array<{
      id: string;
      type: OverlayType;
      fromConstraintPageNo: number;
      toConstraintPageNo: number;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    }>
  ) => void;

  // 내부 Undo/Redo로 복원된 페이지 이동·도면조회 영역을 Rule JSON에도 반영한다.
  onRuleOnlyOverlaysChange?: (
    items: Array<{
      type: 'movetopage' | 'formdrawing';
      constraintPageNo: number;
      x: number;
      y: number;
      width: number;
      height: number;
      value: string;
    }>
  ) => void;
}

export interface EditorWorkspaceHandle {
  // 파일/JSON
  loadPdfFile: (file: File) => void;
  loadPdfFromUrl?: (url: string) => void;
  restoreFromJson: (file: File) => Promise<void>;
  downloadJson: () => void;
  downloadJsonAs: () => void;
  downloadJsonCreate: () => void; // 새로운 버전 서식 생성 (createNewVersion: true)
  exportRuleJsonString: () => string;
  changeDocKey: () => void;

  // 컴포넌트 조작
  addOverlay: (type: OverlayType, option?: string) => void;
  clearPage: () => void;
  clearAll: () => void;

  // 정렬
  alignLeft: () => void;
  alignHCenter: () => void;
  alignRight: () => void;
  alignTop: () => void;
  alignVCenter: () => void;
  alignBottom: () => void;
  distributeHorizontally: () => void;
  distributeVertically: () => void;

  // 크기
  resizeSelectedPlus: () => void;
  resizeSelectedMinus: () => void;
  resizeSelectedWidthPlus: () => void;
  resizeSelectedWidthMinus: () => void;
  resizeSelectedHeightPlus: () => void;
  resizeSelectedHeightMinus: () => void;

  // 아래줄 + 이후 페이지 이동
  shiftBelowAndNext: (dxPct: number, dyPct: number) => void;

  // 글리프 기반 체크박스 자동 배치
  autoDetectGlyphCheckboxes: () => Promise<void>;

  autoDetectCircleSlashByNumber: () => Promise<void>;

  // 페이지 이동
  goPrevPage: () => void;
  goNextPage: () => void;
  goToPage: (page: number) => void;
  getPageInfo: () => { currentPage: number; totalPages: number };
  copyCurrentPage: () => void;
  // deleteCurrentPage: () => { deletedPage: number } | null;
  deleteCurrentPage: () => { deletedConstraintPageNo: number } | null;
  exportToJsonString: () => string;
  restoreFromJsonString: (json: string) => void;
  // 선택된 컴포넌트 ID
  getSelectedOverlayIds: () => string[];
  // 선택된 컴포넌트 정보 (다이얼로그 JSON 생성용)
  getSelectedOverlays: () => OverlayItem[];

  // treelist용: 현재 문서의 모든 circleslash title 목록
  // getAllCircleSlashTitles: () => string[];

  getAllCircleSlashItems: () => { id: string; title: string }[];

  getSelectedOverlay: () => OverlayItem | null;
  updateSelectedOverlay: (patch: Partial<OverlayItem>) => void;
  updateOverlayByUid: (uid: string, patch: Partial<OverlayItem>) => void;
  exportFullState: () => {
    pages: PageItem[];
    overlays: OverlayItem[];
    currentPageId: string | null;
  };

  restoreFullState: (state: {
    pages: PageItem[];
    overlays: OverlayItem[];
    currentPageId: string | null;
  }) => void;

  copyPageRange(params: {
    fromStart: number;
    fromEnd: number;
    insertAfter: number;
  }):
    | {
        fromConstraintPageNo: number;
        toConstraintPageNo: number;
        idMap: Record<string, string>;
      }[]
    | void;
}

// ============================================================================
// EditorWorkspace
// ============================================================================

export const EditorWorkspace = forwardRef(function EditorWorkspace(
  props: EditorWorkspaceProps,
  ref: React.ForwardedRef<EditorWorkspaceHandle>,
) {
  const {
    constraints,
    onPageInfoChange,
    activeIdKeyOverlayUid,
    docId,
    docKey = 'DOC0001',
    onChangeDocKey,
    isOverlayVisible = true,
    scale = 1,
    onOpenConstraintEditor,
    onCopyPageResult,
    onDoubleClickOverlayId,
    onDeleteOverlayIds,
  } = props;

  devLog('[EditorWorkspace] docKey:', docKey);

  // ===== PDF 상태 & 렌더링 =====
  // - PDF 파일/문서 상태, 현재 페이지, 캔버스, 페이지 박스 사이즈 등
  const [file, setFile] = useState<File | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  // const [numPages, setNumPages] = useState(0);
  const [pages, setPages] = useState<PageItem[]>([]);
  const [currentPageId, setCurrentPageId] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const renderTaskRef = useRef<RenderTaskType | null>(null);
  const textLayerTaskRef = useRef<{ cancel: () => void } | null>(null);
  const renderRequestIdRef = useRef(0);

  const [pageBox, setPageBox] = useState<{ w: number; h: number }>({
    w: FIXED_W,
    h: FIXED_H,
  });
  const [pageBoxByPage, setPageBoxByPage] = useState<
    Record<string, { w: number; h: number }>
  >({});

  // ===== 오버레이 상태 & 유틸 =====
  // - 문서 메타, ID 채번, 오버레이 배열, 선택 상태 등

  // 문서 메타 / ID 채번
  // const [docKey, setDocKey] = useState('2345A');
  const seqRef = useRef({
    circleslash: 1000,
    textbox: 2000,
    checkbox: 3000,
    calendar: 4000,
    signature: 5000,
    etc: 6000,
    button: 7000,
    drawing: 8000,
    movetopage: 9000,
  });

  const [meta, setMeta] = useState({
    creationDate: '',
    user: 'admin',
    department: '경영팀',
  });

  // ===== Undo / Redo / History =====
  // - 오버레이 히스토리 스택, 드래그 전 스냅샷 등
  const [overlays, setOverlays] = useState<OverlayItem[]>([]);
  const undoStack = useRef<OverlayItem[][]>([]);
  const redoStack = useRef<OverlayItem[][]>([]);
  const pasteHistory = useRef(new WeakMap<OverlayItem[], { pageNo: number; rules: any[] }>());
  const dragUndoSnapshotRef = useRef<OverlayItem[] | null>(null);
  const pendingOverlayPageMovesRef = useRef<
    Array<{
      id: string;
      type: OverlayType;
      fromConstraintPageNo: number;
      toConstraintPageNo: number;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    }>
  >([]);
  const MAX_HISTORY = 100;

  // ===== Selection / 마퀴 / 그룹 드래그 =====
  // - 선택 박스, 마퀴(드래그 선택), 그룹 드래그 상태 등
  const innerRef = useRef<HTMLDivElement | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [isMarquee, setIsMarquee] = useState(false);
  const [marquee, setMarquee] = useState({ x: 0, y: 0, w: 0, h: 0 });
  const marqueeStartRef = useRef<{ x: number; y: number } | null>(null);

  const groupDragRef = useRef<{
    active: boolean;
    cascade: boolean;
    anchorUid: string | null;
    startPxByUid: Record<string, { x: number; y: number }>;
    startAnchorPx: { x: number; y: number } | null;
    lastDx: number;
    lastDy: number;
  }>({
    active: false,
    cascade: false,
    anchorUid: null,
    startPxByUid: {},
    startAnchorPx: null,
    lastDx: 0,
    lastDy: 0,
  });

  const clipboardRef = useRef<OverlayItem[] | null>(null);
  const clipboardRulesRef = useRef<{ sourcePageNo: number; rules: any[]; sourceIds: string[] } | null>(null);
  const sharedClipboardKey = 'mpps_editor_component_clipboard_v1';

  // ===== PDF 상태 & 렌더링 - worker / 공통 유틸 =====

  // worker 설정
  useEffect(() => {
    (pdfjsLib as any).GlobalWorkerOptions.workerSrc = workerSrc;
  }, []);

  useEffect(() => {
    props.onPdfLoadedChange?.(!!pdfDoc);
  }, [pdfDoc]);

  useEffect(() => {
    const moves = pendingOverlayPageMovesRef.current;
    if (moves.length === 0) return;

    pendingOverlayPageMovesRef.current = [];
    props.onOverlayPageMoves?.(moves);
  }, [overlays, props]);

  useEffect(() => {
    if (!docId) return;
    loadPdfFromUrl(`/pdfs/${docId}.pdf`);
  }, [docId]);

  // 공통 유틸 (PDF/오버레이에서 함께 사용)

  const getTotalPagesInternal = () => pages.length;

  const getPageSize = (pageId?: string) => {
    const pid = pageId ?? currentPageId;
    if (!pid) return pageBox;
    return pageBoxByPage[pid] ?? pageBox;
  };

  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

  const genMeta = () => {
    const now = new Date();
    const z = (n: number) => String(n).padStart(2, '0');
    return {
      creationDate: `${now.getFullYear()}-${z(now.getMonth() + 1)}-${z(
        now.getDate()
      )} ${z(now.getHours())}:${z(now.getMinutes())}:${z(now.getSeconds())}`,
      user: meta.user,
      department: meta.department,
    };
  };

  const syncSeqRefFromOverlays = (items: OverlayItem[]) => {
    const maxByMajor: Record<string, number> = {
      circleslash: 1000,
      textbox: 2000,
      checkbox: 3000,
      calendar: 4000,
      signature: 5000,
      etc: 6000,
      button: 7000,
      drawing: 8000,
      movetopage: 9000,
    };

    items.forEach(o => {
      const m = o.id.match(/(\d{4})$/);
      if (!m) return;
      const seq = Number(m[1]);
      const major = getMajorType(o.type);
      if (seq > maxByMajor[major]) {
        maxByMajor[major] = seq;
      }
    });

    Object.keys(maxByMajor).forEach(k => {
      (seqRef.current as any)[k] = maxByMajor[k];
    });
  };

  const copyCurrentPage = () => {
    if (!currentPageId) return;

    const srcPage = pages.find(p => p.pageId === currentPageId);
    if (!srcPage) return;

    const maxLogicalIndex = Math.max(...pages.map(p => p.logicalPageIndex));

    const newPage: PageItem = {
      pageId: safeUUID(),
      logicalPageIndex: maxLogicalIndex + 1,
      pdfPageNo: srcPage.pdfPageNo,
      constraintPageNo: getNextConstraintPageNo(pages),
      width: srcPage.width,
      height: srcPage.height,
    };

    const idMap: Record<string, string> = {};

    setPages(prev => [...prev, newPage]);

    setOverlays(prev => {
      const next = [
        ...prev,
        ...prev
          .filter(o => o.pageId === srcPage.pageId)
          .map(o => {
            const newId = nextId(o.type, newPage.logicalPageIndex);
            idMap[o.id] = newId;

            return {
              ...o,
              uid: `${o.type}-${Date.now()}-${Math.random()}`,
              id: newId,
              pageId: newPage.pageId,
            };
          }),
      ];

      onCopyPageResult?.({
        fromConstraintPageNo: srcPage.constraintPageNo,
        toConstraintPageNo: newPage.constraintPageNo,
        idMap,
      });

      return next;
    });

    setCurrentPageId(newPage.pageId);
  };

  const deleteCurrentPage = () => {
    if (!currentPageId) return null;
    if (pages.length <= 1) return null;

    const target = pages.find(p => p.pageId === currentPageId);
    if (!target) return null;

    const deletedLogicalPageIndex = target.logicalPageIndex;
    const deletedConstraintPageNo = target.constraintPageNo;

    const nextPages = pages
      .filter(p => p.pageId !== currentPageId)
      .map(p =>
        p.logicalPageIndex > deletedLogicalPageIndex
          ? { ...p, logicalPageIndex: p.logicalPageIndex - 1 }
          : p
      );

    setOverlays(prev => prev.filter(o => o.pageId !== currentPageId));
    setPages(nextPages);

    const next =
      nextPages.find(p => p.logicalPageIndex === deletedLogicalPageIndex) ??
      nextPages.find(p => p.logicalPageIndex === deletedLogicalPageIndex - 1);

    setCurrentPageId(next?.pageId ?? null);

    return { deletedConstraintPageNo };
  };

  //
  const copyPageRange = ({
    fromStart,
    fromEnd,
    insertAfter,
  }: {
    fromStart: number;
    fromEnd: number;
    insertAfter: number;
  }) => {
    if (fromStart > fromEnd) return;

    const sourcePages = pages
      .filter(
        p => p.logicalPageIndex >= fromStart && p.logicalPageIndex <= fromEnd
      )
      .sort((a, b) => a.logicalPageIndex - b.logicalPageIndex);

    if (sourcePages.length === 0) return;

    const insertIndex = pages.findIndex(
      p => p.logicalPageIndex === insertAfter
    );
    if (insertIndex === -1) return;

    const results: {
      fromConstraintPageNo: number;
      toConstraintPageNo: number;
      idMap: Record<string, string>;
    }[] = [];

    const newPages: PageItem[] = [];
    const newOverlays: OverlayItem[] = [];
    let logicalOffset = insertAfter;

    sourcePages.forEach(srcPage => {
      const newPageId = safeUUID();
      logicalOffset++;

      const idMap: Record<string, string> = {};
      const newConstraintPageNo = getNextConstraintPageNo([
        ...pages,
        ...newPages,
      ]);

      const newPage: PageItem = {
        ...srcPage,
        pageId: newPageId,
        logicalPageIndex: logicalOffset,
        constraintPageNo: newConstraintPageNo,
      };

      newPages.push(newPage);

      overlays
        .filter(o => o.pageId === srcPage.pageId)
        .forEach(o => {
          const newId = nextId(o.type, logicalOffset);
          idMap[o.id] = newId;

          newOverlays.push({
            ...o,
            uid: `${o.type}-${Date.now()}-${Math.random()}`,
            id: newId,
            pageId: newPageId,
          });
        });

      results.push({
        fromConstraintPageNo: srcPage.constraintPageNo,
        toConstraintPageNo: newConstraintPageNo,
        idMap,
      });
    });

    const updatedPages = pages.map(p =>
      p.logicalPageIndex > insertAfter
        ? {
            ...p,
            logicalPageIndex: p.logicalPageIndex + sourcePages.length,
          }
        : p
    );

    setPages([
      ...updatedPages.slice(0, insertIndex + 1),
      ...newPages,
      ...updatedPages.slice(insertIndex + 1),
    ]);

    setOverlays(prev => [...prev, ...newOverlays]);
    setCurrentPageId(newPages[0].pageId);

    return results;
  };

  const nextId = (type: OverlayType, page: number) => {
    const major = getMajorType(type);
    const cur = ++(seqRef.current as any)[major];

    const p = String(page).padStart(3, '0');
    const c = String(cur).padStart(4, '0');

    return `${p}${c}`;
  };

  const selectedInPage = () =>
    overlays.filter(
      o => o.pageId === currentPageId && selected.includes(o.uid)
    );

  const toPx = (ov: OverlayItem) => {
    const { w: PW, h: PH } = getPageSize(ov.pageId);
    const w = ov.wPct * PW;
    const h = ov.hPct * PH;
    const x = ov.xPct * PW;
    const y = ov.yPct * PH;
    if (isSquareType(ov.type)) {
      const s = Math.min(w, h);
      return { x, y, w: s, h: s };
    }
    return { x, y, w, h };
  };

  const pushUndoSnapshot = (snapshot?: OverlayItem[]) => {
    const snap = snapshot ?? overlays.map(o => ({ ...o }));
    undoStack.current.push(snap);
    if (undoStack.current.length > MAX_HISTORY) undoStack.current.shift();
    redoStack.current = [];
  };

  const clearHistory = () => {
    undoStack.current = [];
    redoStack.current = [];
    dragUndoSnapshotRef.current = null;
  };

  const undo = () => {
    if (!undoStack.current.length) return;
    const prevSnap = undoStack.current.pop()!;
    const currentSnap = overlays.map(o => ({ ...o }));
    const pasteEntry = pasteHistory.current.get(prevSnap);
    if (pasteEntry) {
      props.onPasteRulesHistory?.(pasteEntry, 'undo');
      pasteHistory.current.set(currentSnap, pasteEntry);
    }
    redoStack.current.push(currentSnap);
    setOverlays(prevSnap.map(o => ({ ...o })));
    syncRuleOnlyOverlays(prevSnap);
  };

  const redo = () => {
    if (!redoStack.current.length) return;
    const nextSnap = redoStack.current.pop()!;
    const currentSnap = overlays.map(o => ({ ...o }));
    const pasteEntry = pasteHistory.current.get(nextSnap);
    if (pasteEntry) {
      props.onPasteRulesHistory?.(pasteEntry, 'redo');
      pasteHistory.current.set(currentSnap, pasteEntry);
    }
    undoStack.current.push(currentSnap);
    setOverlays(nextSnap.map(o => ({ ...o })));
    syncRuleOnlyOverlays(nextSnap);
  };

  const syncRuleOnlyOverlays = (items: OverlayItem[]) => {
    const ruleOnlyItems = items.flatMap(item => {
      if (item.type !== 'movetopage' && item.type !== 'formdrawing') return [];

      const page = pages.find(candidate => candidate.pageId === item.pageId);
      if (!page) return [];

      return [{
        type: item.type,
        constraintPageNo: page.constraintPageNo,
        x: Math.round(item.xPct * page.width),
        y: Math.round(item.yPct * page.height),
        width: Math.round(item.wPct * page.width),
        height: Math.round(item.hPct * page.height),
        value: String(item.value ?? ''),
      }];
    });

    props.onRuleOnlyOverlaysChange?.(ruleOnlyItems);
  };

  // ===== PDF 상태 & 렌더링 - 파일 로드 / 렌더링 =====

  const loadPdfFromUrl = async (url: string) => {
    const res = await fetch(url);
    if (!res.ok) {
      alert('PDF 파일을 불러오지 못했습니다.');
      return;
    }

    const blob = await res.blob();
    const file = new File([blob], 'remote.pdf', {
      type: 'application/pdf',
    });

    setFile(file);
    // setHasPdfLoaded(true);
    setOverlays([]);
    setSelected([]);
    clearHistory();
  };

  // PDF 로드 (File 기준)
  useEffect(() => {
    if (!file) {
      setPdfDoc(null);
      setCurrentPageId(null);
      return;
    }

    const reader = new FileReader();
    reader.onload = async () => {
      const arrayBuffer = reader.result as ArrayBuffer;
      const makeData = () => {
        const copy = arrayBuffer.slice(0); // 새로운 ArrayBuffer 생성
        return new Uint8Array(copy); // 이 복사본으로 Uint8Array 생성
      };

      const tryLoad = async (withCMap: boolean) => {
        const data = makeData();
        const loadingTask = (pdfjsLib as any).getDocument(
          withCMap
            ? {
                data,
                cMapUrl: '/mpps/static/e-link-v2/pdfjs/cmaps/',
                cMapPacked: true,
              }
            : { data }
        );
        const doc: PDFDocumentProxy = await loadingTask.promise;
        setPdfDoc(doc);

        // setNumPages(doc.numPages);
        const newPages: PageItem[] = Array.from(
          { length: doc.numPages },
          (_, i) => ({
            pageId: safeUUID(),
            logicalPageIndex: i + 1,
            pdfPageNo: i + 1,
            constraintPageNo: i + 1,
            width: FIXED_W,
            height: FIXED_H,
          })
        );

        setPages(newPages);
        setCurrentPageId(newPages[0]?.pageId ?? null);
        setMeta(genMeta());
        clearHistory();
        setOverlays([]);
        setPageBoxByPage({});
      };

      try {
        await tryLoad(true);
      } catch (e) {
        devWarn('[EditorWorkspace] load with CMap failed, retry', e);
        await tryLoad(false);
      }
    };

    reader.readAsArrayBuffer(file);
  }, [file]);

  // PDF 렌더링
  useEffect(() => {
    if (!pdfDoc || isOverlayVisible) {
      textLayerTaskRef.current?.cancel();
      textLayerTaskRef.current = null;
      textLayerRef.current?.replaceChildren();

      if (!pdfDoc) return;
    }

    const requestId = ++renderRequestIdRef.current;

    const render = async () => {
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch (e) {
          devWarn('[EditorWorkspace] cancel renderTask failed', e);
        }
        renderTaskRef.current = null;
      }

      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const textLayerContainer = textLayerRef.current;

      textLayerTaskRef.current?.cancel();
      textLayerTaskRef.current = null;
      textLayerContainer?.replaceChildren();

      const pg = pages.find(p => p.pageId === currentPageId);
      const pdfPageNo = pg?.pdfPageNo ?? 1;

      // 템플릿 JSON에는 남아 있지만 새 PDF에는 존재하지 않는 페이지는 빈 캔버스로 표시한다. 이전 PDF 페이지가 캔버스에 남아 마지막 페이지가
      // 반복되어 보이는 것을 막는다. 페이지 복사본은 유효한 pdfPageNo를 그대로 참조하므로 이 분기에 들어오지 않는다.
      if (pdfPageNo < 1 || pdfPageNo > pdfDoc.numPages) {
        const drawW = pg?.width || FIXED_W;
        const drawH = pg?.height || FIXED_H;
        const dpr = window.devicePixelRatio || 1;

        if (currentPageId) {
          setPageBox({ w: drawW, h: drawH });
          setPageBoxByPage(prev => ({
            ...prev,
            [currentPageId]: { w: drawW, h: drawH },
          }));
        }

        canvas.style.width = `${drawW}px`;
        canvas.style.height = `${drawH}px`;
        resetCanvas(canvas, ctx, drawW * dpr, drawH * dpr);
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        return;
      }

      let page: PDFPageProxy;

      try {
        page = await pdfDoc.getPage(pdfPageNo);
      } catch (e) {
        devWarn('[EditorWorkspace] getPage failed', e);
        return;
      }

      if (requestId !== renderRequestIdRef.current) return;

      const viewport = page.getViewport({
        scale: 1,
        rotation: normalizePdfRotation((page as any).rotate),
      });

      const isLandscape = viewport.width > viewport.height;
      const BW = isLandscape ? FIXED_H : FIXED_W;
      const BH = isLandscape ? FIXED_W : FIXED_H;

      const { s, drawW, drawH } = getPageFit(
        viewport.width,
        viewport.height,
        BW,
        BH
      );

      if (currentPageId) {
        setPageBox({ w: drawW, h: drawH });
        setPageBoxByPage(prev => ({
          ...prev,
          [currentPageId]: { w: drawW, h: drawH },
        }));
      }

      const dpr = window.devicePixelRatio || 1;
      canvas.style.width = `${drawW}px`;
      canvas.style.height = `${drawH}px`;

      resetCanvas(canvas, ctx, drawW * dpr, drawH * dpr);

      if (requestId !== renderRequestIdRef.current) return;

      const task = (page as any).render({
        canvasContext: ctx as any,
        viewport,
        transform: [s * dpr, 0, 0, s * dpr, 0, 0],
      }) as any;

      renderTaskRef.current = task as RenderTaskType;

      try {
        await task.promise;
      } catch (e: any) {
        if (e?.name !== 'RenderingCancelledException') {
          devWarn('[EditorWorkspace] render task error', e);
        }
      } finally {
        if (renderTaskRef.current === task) {
          renderTaskRef.current = null;
        }
      }

      if (
        requestId !== renderRequestIdRef.current ||
        !textLayerContainer ||
        isOverlayVisible
      ) {
        return;
      }

      try {
        // Canvas에는 PDF를 그리고, 동일한 위치에는 투명 텍스트 레이어를 만든다.
        // 텍스트 레이어는 원본 PDF 글자의 선택·복사 전용이며 JSON에는 저장하지 않는다.
        const textContent = await page.getTextContent();
        if (requestId !== renderRequestIdRef.current) return;

        textLayerContainer.style.setProperty('--scale-factor', String(s));
        const textLayer = new pdfjsLib.TextLayer({
          textContentSource: textContent,
          container: textLayerContainer,
          viewport,
        });
        textLayerTaskRef.current = textLayer;
        await textLayer.render();
      } catch (e: any) {
        if (e?.name !== 'AbortException') {
          devWarn('[EditorWorkspace] text layer render failed', e);
        }
      } finally {
        textLayerTaskRef.current = null;
      }
    };

    void render();

    return () => {
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch (e) {
          devWarn('[EditorWorkspace] cancel on cleanup failed', e);
        }
        renderTaskRef.current = null;
      }
      textLayerTaskRef.current?.cancel();
      textLayerTaskRef.current = null;
    };
  }, [pdfDoc, currentPageId, isOverlayVisible]);

  // 페이지 전환 시 pageBox 동기화 (이미 계산된 값 즉시 반영)
  useEffect(() => {
    if (!currentPageId) return;
    const pb = pageBoxByPage[currentPageId];
    if (pb) setPageBox(pb);
  }, [currentPageId, pageBoxByPage]);

  // 상위로 페이지 정보 전달
  useEffect(() => {
    const total = getTotalPagesInternal();
    const currentPage =
      pages.find(p => p.pageId === currentPageId)?.logicalPageIndex ?? 1;

    onPageInfoChange?.({
      currentPage,
      totalPages: total,
    });
  }, [currentPageId, pages, onPageInfoChange]);

  // ===== 위치/크기 적용 헬퍼 (오버레이용) =====

  const applyRect = (
    uid: string,
    left: number,
    top: number,
    width: number,
    height: number
  ) => {
    pushUndoSnapshot();
    setOverlays(prev => {
      const next = prev.map(o => {
        if (o.uid !== uid) return o;
        const { w: PW, h: PH } = getPageSize(o.pageId);

        const wPct = clamp01(width / PW);
        const hPct = clamp01(height / PH);
        const xPct = clamp01(left / PW);
        const yPct = clamp01(top / PH);

        const finalW = isSquareType(o.type) ? Math.min(wPct, hPct) : wPct;
        const finalH = isSquareType(o.type) ? Math.min(wPct, hPct) : hPct;

        return {
          ...o,
          xPct: Math.max(0, Math.min(1 - finalW, xPct)),
          yPct: Math.max(0, Math.min(1 - finalH, yPct)),
          wPct: finalW,
          hPct: finalH,
        };
      });
      return next;
    });
  };

  const applyPos = (uid: string, left: number, top: number) => {
    setOverlays(prev =>
      prev.map(o => {
        if (o.uid !== uid) return o;

        const { w: PW, h: PH } = getPageSize(o.pageId);
        const sW = isSquareType(o.type) ? Math.min(o.wPct, o.hPct) : o.wPct;
        const sH = isSquareType(o.type) ? Math.min(o.wPct, o.hPct) : o.hPct;

        const w = sW * PW;
        const h = sH * PH;

        const clampedX = Math.max(0, Math.min(PW - w, left));
        const clampedY = Math.max(0, Math.min(PH - h, top));

        return {
          ...o,
          xPct: clampedX / PW,
          yPct: clampedY / PH,
        };
      })
    );
  };

  // ===== 오버레이 추가/삭제 =====

  /** 이동 페이지/도면조회 컴포넌트의 값을 같은 규칙으로 입력·검증한다. */
  const promptSpecialOverlayValue = (
    type: OverlayType,
    currentValue = ''
  ): string | null => {
    if (type === 'movetopage') {
      const target = window
        .prompt('이동할 페이지 번호를 입력하세요', currentValue)
        ?.trim();

      if (target == null) return null;

      const targetNo = Number(target);
      if (!Number.isFinite(targetNo) || targetNo <= 0) {
        alert('이동할 페이지 번호는 1 이상의 숫자로 입력해야 합니다.');
        return null;
      }

      return String(targetNo);
    }

    if (type === 'formdrawing') {
      const drawingValue = window
        .prompt('도면조회 연결값을 입력하세요', currentValue)
        ?.trim();

      if (drawingValue == null) return null;
      if (!drawingValue) {
        alert('도면조회 연결값은 필수입니다.');
        return null;
      }

      return drawingValue;
    }

    return null;
  };

  const editSpecialOverlayValue = (overlay: OverlayItem) => {
    const value = promptSpecialOverlayValue(
      overlay.type,
      String(overlay.value ?? '')
    );
    if (value == null) return;

    setOverlays(prev =>
      prev.map(item => (item.uid === overlay.uid ? { ...item, value } : item))
    );
  };

  const addOverlay = (type: OverlayType, option?: string) => {
    if (!pdfDoc) return;

    // circleslash는 title 필수
    let title = '';
    if (type === 'circleslash') {
      title = window.prompt('항목 이름(title)을 입력하세요')?.trim() || '';
      if (!title) {
        alert('title은 필수입니다.');
        return;
      }
    }

    pushUndoSnapshot();

    const def: Record<
      OverlayType,
      { wPct: number; hPct: number; value: string }
    > = {
      circleslash: { wPct: 0.04, hPct: 0.04, value: '' },

      textbox: { wPct: 0.32, hPct: 0.04, value: '' },
      textbox_ml: { wPct: 0.32, hPct: 0.08, value: '' },
      textbox_multiline: { wPct: 0.32, hPct: 0.08, value: '' },
      textbox_num: { wPct: 0.24, hPct: 0.04, value: '' },
      textbox_unusing: { wPct: 0.32, hPct: 0.04, value: '' },
      textbox_name: { wPct: 0.24, hPct: 0.04, value: '' },
      textbox_verifier: { wPct: 0.24, hPct: 0.04, value: '' },

      checkbox: { wPct: 0.02, hPct: 0.02, value: 'n' },

      calendar: { wPct: 0.26, hPct: 0.04, value: '' },

      signature_worker: { wPct: 0.18, hPct: 0.04, value: '' },
      signature_verifier: { wPct: 0.18, hPct: 0.04, value: '' },

      satisfactionbox: { wPct: 0.18, hPct: 0.04, value: '' },
      button_o: { wPct: 0.055, hPct: 0.04, value: '' },
      button_ox: { wPct: 0.18, hPct: 0.04, value: '' },
      button_oxr: { wPct: 0.18, hPct: 0.04, value: '' },
      button_oxt: { wPct: 0.18, hPct: 0.04, value: '' },
      button_oxtr: { wPct: 0.18, hPct: 0.04, value: '' },
      movetopage: { wPct: 0.32, hPct: 0.035, value: '' },
      formdrawing: { wPct: 0.32, hPct: 0.035, value: '' },
    };

    const preset = def[type];
    if (!preset) {
      console.error('[addOverlay] undefined preset for type:', type);
      alert(`정의되지 않은 오버레이 타입입니다: ${type}`);
      return;
    }

    let { wPct, hPct } = preset;
    let { value } = preset;

    const finalOption =
      type === 'calendar' ? option || 'yyyy-MM-dd' : undefined;

    if (type === 'calendar') {
      const calendarPreview = getCalendarPreview(finalOption);
      wPct = calendarPreview.wPct;
      hPct = calendarPreview.hPct;
    }

    if (type === 'movetopage' || type === 'formdrawing') {
      const specialValue = promptSpecialOverlayValue(type, value);
      if (specialValue == null) return;
      value = specialValue;
    }
    if (isSquareType(type)) {
      const s = Math.min(wPct, hPct);
      wPct = s;
      hPct = s;
    }

    const pg = pages.find(p => p.pageId === currentPageId);
    if (!pg) return;
    const id = nextId(type, pg.logicalPageIndex);
    setOverlays(prev => [
      ...prev,
      {
        uid: `${type}-${Date.now()}-${Math.random()}`,
        id,
        title: type === 'circleslash' ? title : '',
        type,
        ...(finalOption ? { option: finalOption } : {}),
        xPct: 0.25,
        yPct: 0.25,
        wPct,
        hPct,
        pageId: currentPageId!,
        value,
      },
    ]);
  };

  const clearPage = () => {
    const currentPage = pages.find(p => p.pageId === currentPageId);

    const deletedIds = overlays
      .filter(o => o.pageId === currentPageId)
      .map(o => o.id)
      .filter(Boolean)
      .map(String);

    pushUndoSnapshot();
    setOverlays(prev => prev.filter(o => o.pageId !== currentPageId));
    setSelected([]);

    onDeleteOverlayIds?.(deletedIds, {
      clearPage: true,
      constraintPageNo: currentPage?.constraintPageNo,
    });
  };

  const resetSeqRef = () => {
    seqRef.current = {
      circleslash: 1000,
      textbox: 2000,
      checkbox: 3000,
      calendar: 4000,
      signature: 5000,
      etc: 6000,
      button: 7000,
      drawing: 8000,
      movetopage: 9000,
    };
  };

  const clearAll = () => {
    const deletedIds = overlays
      .map(o => o.id)
      .filter(Boolean)
      .map(String);

    pushUndoSnapshot();
    setOverlays([]);
    setSelected([]);
    clearHistory();

    resetSeqRef();

    onDeleteOverlayIds?.(deletedIds, { clearAll: true });
  };

  // ===== JSON 저장/복원 =====
  const buildPagesJson = () => {
    return pages.map(pg => {
      const items = overlays.filter(o => o.pageId === pg.pageId);
      const componentItems = items.filter(
        o => o.type !== 'movetopage' && o.type !== 'formdrawing'
      );

      return {
        page: pg.logicalPageIndex,
        pdfPageNo: pg.pdfPageNo,
        constraintPageNo: pg.constraintPageNo,
        width: pg.width,
        height: pg.height,
        isChange: componentItems.length > 0 ? 'Y' : 'N',
        components: componentItems.map(o => {
          const saveMeta = getSaveComponentMeta(o.type, o.option);

          return {
            id: o.id,
            ...(o.id_key ? { id_key: o.id_key } : {}),
            ...(o.type === 'checkbox' && o.checked_value
              ? { checked_value: o.checked_value }
              : {}),
            ...(o.type === 'checkbox' && o.checked_value_source_id
              ? { checked_value_source_id: o.checked_value_source_id }
              : {}),
            ...(o.type === 'circleslash' ? { title: o.title ?? '' } : {}),
            ...saveMeta,
            x: Math.round(o.xPct * pg.width),
            y: Math.round(o.yPct * pg.height),
            width: Math.round(o.wPct * pg.width),
            height: Math.round(o.hPct * pg.height),
            xPct: o.xPct,
            yPct: o.yPct,
            wPct: o.wPct,
            hPct: o.hPct,
            value: o.value ?? '',
          };
        }),
      };
    });
  };

  const buildTemplateJson = () => {
    if (!pdfDoc) return null;

    return {
      doc: {
        id: '',
        publishId: '',
        name: '',
        doc_type: '',
      },
      pages: buildPagesJson(),
    };
  };

  // Rule(JSON) 생성 함수
  const buildRuleJson = () => {
    const baseConstraints = constraints ?? { pages: [] };

    const moveToPageByConstraintPageNo = new Map<number, any[]>();

    const formDrawingByConstraintPageNo = new Map<number, any[]>();

    pages.forEach(pg => {
      const moveItems = overlays.filter(
        o => o.pageId === pg.pageId && o.type === 'movetopage'
      );

      if (moveItems.length > 0) {
        moveToPageByConstraintPageNo.set(
          Number(pg.constraintPageNo),
          moveItems.map(o => ({
            x: Math.round(o.xPct * pg.width),
            y: Math.round(o.yPct * pg.height),
            width: Math.round(o.wPct * pg.width),
            height: Math.round(o.hPct * pg.height),
            targetPdfPage: Number(o.value || 1),
          }))
        );
      }

      const formDrawingItems = overlays.filter(
        o => o.pageId === pg.pageId && o.type === 'formdrawing'
      );

      if (formDrawingItems.length > 0) {
        formDrawingByConstraintPageNo.set(
          Number(pg.constraintPageNo),
          formDrawingItems.map(o => ({
            x: Math.round(o.xPct * pg.width),
            y: Math.round(o.yPct * pg.height),
            width: Math.round(o.wPct * pg.width),
            height: Math.round(o.hPct * pg.height),
            value: String(o.value ?? ''),
          }))
        );
      }
    });

    const existingPages = Array.isArray(baseConstraints.pages)
      ? baseConstraints.pages
      : [];

    const used = new Set<number>();

    const managedConstraintPageNos = new Set(
      pages.map(pg => Number(pg.constraintPageNo)).filter(Number.isFinite)
    );

    const mergedPages = existingPages.map((page: any) => {
      const constraintPageNo = Number(page.constraintPageNo);
      const moveList = moveToPageByConstraintPageNo.get(constraintPageNo);
      const formDrawingList =
        formDrawingByConstraintPageNo.get(constraintPageNo);

      if (!managedConstraintPageNos.has(constraintPageNo)) {
        return page;
      }

      used.add(constraintPageNo);

      const { movetopage, formdrawing, ...restPage } = page;

      const nextPage: any = { ...restPage };

      if (moveList && moveList.length > 0) {
        nextPage.movetopage = moveList;
      }

      if (formDrawingList && formDrawingList.length > 0) {
        nextPage.formdrawing = formDrawingList;
      }

      return nextPage;
    });

    const extraConstraintPageNos = new Set<number>([
      ...Array.from(moveToPageByConstraintPageNo.keys()),
      ...Array.from(formDrawingByConstraintPageNo.keys()),
    ]);

    extraConstraintPageNos.forEach(constraintPageNo => {
      if (used.has(constraintPageNo)) return;

      const moveList = moveToPageByConstraintPageNo.get(constraintPageNo);
      const formDrawingList =
        formDrawingByConstraintPageNo.get(constraintPageNo);

      const nextPage: any = {
        constraintPageNo,
        components: [],
        dialog: [],
        qr_dialog: [],
        sections: [],
      };

      if (moveList && moveList.length > 0) {
        nextPage.movetopage = moveList;
      }

      if (formDrawingList && formDrawingList.length > 0) {
        nextPage.formdrawing = formDrawingList;
      }

      mergedPages.push(nextPage);
    });

    const nextConstraints = {
      ...baseConstraints,
      pages: mergedPages,
    };

    const hasPageRule =
      Array.isArray(nextConstraints.pages) &&
      nextConstraints.pages.some((p: any) => {
        const hasComponents =
          Array.isArray(p.components) && p.components.length > 0;

        const hasDialog = Array.isArray(p.dialog) && p.dialog.length > 0;

        const hasQrDialog =
          Array.isArray(p.qr_dialog) && p.qr_dialog.length > 0;

        const hasSections = Array.isArray(p.sections) && p.sections.length > 0;

        const hasMoveToPage =
          Array.isArray(p.movetopage) && p.movetopage.length > 0;

        const hasFormDrawing =
          Array.isArray(p.formdrawing) && p.formdrawing.length > 0;

        return (
          hasComponents ||
          hasDialog ||
          hasQrDialog ||
          hasSections ||
          hasMoveToPage ||
          hasFormDrawing
        );
      });

    const hasTreeList =
      Array.isArray(nextConstraints.treelist) &&
      nextConstraints.treelist.length > 0;

    if (!hasPageRule && !hasTreeList) {
      return { pages: [] };
    }

    return nextConstraints;
  };

  const downloadJson = () => {
    const data = buildTemplateJson();
    if (!data) return;
    const blob = new Blob([JSON.stringify(data, null, 2)], {
      type: 'application/json',
    });
    saveAs(blob, `template_${new Date().toISOString().slice(0, 10)}.json`);
  };

  const downloadJsonAs = () => {
    const data = buildTemplateJson();
    if (!data) return;
    const today = new Date().toISOString().slice(0, 10);
    const defaultBase = `template_${docKey}_${today}`;
    const input = prompt(
      '저장할 파일명을 입력하세요 (확장자 없이 또는 .json 포함):',
      defaultBase
    );
    if (input === null) return;
    const safeBase = input.trim().replace(/[/\\?%*:|"<>]/g, '_');
    const fileName = safeBase.toLowerCase().endsWith('.json')
      ? safeBase
      : `${safeBase}.json`;
    const blob = new Blob([JSON.stringify(data, null, 2)], {
      type: 'application/json',
    });
    saveAs(blob, fileName);
  };

  // 저장 (없으면 생성, 있으면 수정)
  const downloadJsonCreate = async () => {
    // Overlay(JSON)
    const templateJson = buildTemplateJson();

    // Constraint(JSON)
    const ruleJson = buildRuleJson();

    /*devLog('downloadJsonCreate size =', {
      overlayCount:
        templateJson?.pages?.reduce(
          (sum: number, page: any) => sum + (page.components?.length ?? 0),
          0
        ) ?? 0,
      rulePageCount: ruleJson?.pages?.length ?? 0,
    });*/

    if (!templateJson) return;

    try {
      const urlParams = new URLSearchParams(window.location.search);
      const FRM_UNQ_KY_VAL = urlParams.get('FRM_UNQ_KY_VAL');

      if (!FRM_UNQ_KY_VAL) {
        alert('서식 키가 없습니다. PDF를 먼저 불러온 후 저장해주세요.');
        return;
      }

      devLog(
        `[EditorWorkspace] API Request: POST /FormJsonSave_M.do (FRM_UNQ_KY_VAL=${FRM_UNQ_KY_VAL})`
      );

      // 큰 JSON 전송 안정성을 위해 FormData 사용
      const formData = new FormData();
      formData.append('FRM_UNQ_KY_VAL', FRM_UNQ_KY_VAL);
      formData.append('FRM_OVER_JSON', JSON.stringify(templateJson));
      formData.append('FRM_CONS_JSON', JSON.stringify(ruleJson));

      const response = await axios.post('/mpps/FormJsonSave_M.do', formData, {
        withCredentials: true,
        timeout: 30000,
      });

      devLog('[EditorWorkspace] Form JSON saved:', response.data);
      const message = response.data?.resultMsg || '서식이 저장되었습니다.';
      alert(`✅ ${message}`);
    } catch (error: any) {
      console.error('[EditorWorkspace] Form save error:', error);

      const errorMessage =
        error.response?.data?.error || error.message || '알 수 없는 오류';

      if (error.code === 'ECONNABORTED') {
        alert(`저장 중 타임아웃이 발생했습니다.\n\n잠시 후 다시 시도해주세요.`);
      } else {
        alert(`저장 중 오류가 발생했습니다.\n\n${errorMessage}`);
      }
    }
  };

  const restoreFromJson = async (jf: File) => {
    try {
      const txt = await jf.text();
      const obj = JSON.parse(txt);
      if (!Array.isArray(obj?.pages)) {
        alert('올바른 템플릿 JSON 포맷이 아닙니다.\n(pages 배열이 없습니다)');
        return;
      }

      const firstPage = obj.pages[0];
      const firstComp = firstPage?.components?.[0];

      const looksLikeConstraint =
        (!!obj.docId && !obj.doc) ||
        (firstComp &&
          !firstComp.type &&
          (firstComp.constraints || firstComp.events || firstComp.groupby));

      if (looksLikeConstraint) {
        alert(
          '이 파일은 "Rule JSON"으로 보입니다.\n상단의 "Rule 불러오기" 버튼을 사용해 주세요.'
        );
        return;
      }

      pushUndoSnapshot();

      const restored: OverlayItem[] = [];
      const pbp: Record<string, { w: number; h: number }> = {};
      const usedIds = new Set<string>(); // ★ 추가: 중복 ID 방지
      const MIN_PCT = 0.0025;

      const newPages: PageItem[] = obj.pages.map((pg: any, index: number) => ({
        pageId: safeUUID(),
        logicalPageIndex: Number(pg.page) || index + 1,
        pdfPageNo: pg.pdfPageNo ?? index + 1,
        constraintPageNo: Number(pg.constraintPageNo) || index + 1,
        width: pg.width || FIXED_W,
        height: pg.height || FIXED_H,
      }));

      // 새 PDF가 기존 템플릿보다 페이지가 많아진 경우, JSON에 없는 실제
      // PDF 페이지도 빈 템플릿 페이지로 유지한다. 기존 페이지의 컴포넌트와
      // Rule 연결(constraintPageNo)은 건드리지 않는다.
      const pdfPageCount = pdfDoc?.numPages ?? 0;
      const mappedPdfPages = new Set(
        newPages
          .map(page => Number(page.pdfPageNo))
          .filter(pageNo => Number.isFinite(pageNo) && pageNo > 0)
      );
      let nextLogicalPageIndex = Math.max(
        0,
        ...newPages.map(page => Number(page.logicalPageIndex) || 0)
      );
      let nextConstraintPageNo = Math.max(
        0,
        ...newPages.map(page => Number(page.constraintPageNo) || 0)
      );

      for (let pdfPageNo = 1; pdfPageNo <= pdfPageCount; pdfPageNo += 1) {
        if (mappedPdfPages.has(pdfPageNo)) continue;

        nextLogicalPageIndex += 1;
        nextConstraintPageNo += 1;
        newPages.push({
          pageId: safeUUID(),
          logicalPageIndex: nextLogicalPageIndex,
          pdfPageNo,
          constraintPageNo: nextConstraintPageNo,
          width: FIXED_W,
          height: FIXED_H,
        });
      }

      setPages(newPages);

      obj.pages.forEach((pg: any) => {
        const pageNo: number = Number(pg.page) || 1;
        const W: number = pg.width || FIXED_W;
        const H: number = pg.height || FIXED_H;
        const pageId = newPages[pageNo - 1]?.pageId;
        if (pageId) {
          pbp[pageId] = { w: W, h: H };
        }

        (pg.components || []).forEach((c: any) => {
          const xPct = typeof c.xPct === 'number' ? c.xPct : c.x / W;
          const yPct = typeof c.yPct === 'number' ? c.yPct : c.y / H;
          const wPct = typeof c.wPct === 'number' ? c.wPct : c.width / W;
          const hPct = typeof c.hPct === 'number' ? c.hPct : c.height / H;

          const editorType = getEditorOverlayType(String(c.type));
          const editorOption =
            editorType === 'calendar'
              ? String(c.option || 'yyyy-MM-dd')
              : undefined;

          let id = String(c.id);

          // 이미 사용된 ID면 새로 생성
          if (usedIds.has(id)) {
            id = nextId(editorType, pageNo);
          }

          usedIds.add(id);

          restored.push({
            uid: `${editorType}-${Date.now()}-${Math.random()}`,
            id,
            id_key: typeof c.id_key === 'string' ? c.id_key : undefined,
            checked_value:
              editorType === 'checkbox' && typeof c.checked_value === 'string'
                ? c.checked_value
                : undefined,
            checked_value_source_id:
              editorType === 'checkbox' &&
              typeof c.checked_value_source_id === 'string'
                ? c.checked_value_source_id
                : undefined,
            title: editorType === 'circleslash' ? (c.title ?? '') : '',
            type: editorType,
            ...(editorOption ? { option: editorOption } : {}),
            xPct: Math.max(0, Math.min(1, xPct)),
            yPct: Math.max(0, Math.min(1, yPct)),
            wPct: Math.max(MIN_PCT, Math.min(1, wPct)),
            hPct: Math.max(MIN_PCT, Math.min(1, hPct)),
            pageId: newPages[pageNo - 1]?.pageId,
            value: typeof c.value === 'string' ? c.value : '',
          });
        });
      });

      setOverlays(restored);
      syncSeqRefFromOverlays(restored);
      setCurrentPageId(newPages[0]?.pageId ?? null);
      setSelected([]);
      setPageBoxByPage(pbp);
      if (newPages[0]?.pageId && pbp[newPages[0].pageId]) {
        setPageBox(pbp[newPages[0].pageId]);
      }
    } catch (err) {
      console.error(err);
      alert('JSON 로드 중 오류가 발생했습니다.');
    }
  };

  useEffect(() => {
    if (!constraints || !Array.isArray(constraints.pages)) return;
    if (!pages.length) return;

    const hasRuleOnlyOverlayInRule = constraints.pages.some(
      (rulePage: any) =>
        (Array.isArray(rulePage.movetopage) &&
          rulePage.movetopage.length > 0) ||
        (Array.isArray(rulePage.formdrawing) && rulePage.formdrawing.length > 0)
    );

    if (!hasRuleOnlyOverlayInRule) return;

    setOverlays(prev => {
      const isRestoredRuleOnlyOverlay = (overlay: OverlayItem) =>
        (overlay.type === 'movetopage' &&
          overlay.id.startsWith('movetopage_')) ||
        (overlay.type === 'formdrawing' &&
          overlay.id.startsWith('formdrawing_'));

      // Rule에서 복원된 항목만 교체한다.
      // 에디터에서 새로 추가했지만 아직 Rule에 저장되지 않은 항목은 유지해야
      // 일반 컴포넌트를 삭제할 때 함께 사라지지 않는다.
      const withoutRestoredRuleOnly = prev.filter(
        overlay => !isRestoredRuleOnlyOverlay(overlay)
      );

      const restoredMoveToPage: OverlayItem[] = [];
      const restoredFormDrawing: OverlayItem[] = [];

      constraints.pages.forEach((rulePage: any) => {
        const constraintPageNo = Number(rulePage.constraintPageNo);
        const pg = pages.find(
          p => Number(p.constraintPageNo) === constraintPageNo
        );

        if (!pg) return;

        const list = Array.isArray(rulePage.movetopage)
          ? rulePage.movetopage
          : [];

        list.forEach((m: any, index: number) => {
          restoredMoveToPage.push({
            uid: `movetopage-${constraintPageNo}-${index}-${Date.now()}`,
            id: `movetopage_${constraintPageNo}_${index + 1}`,
            title: '',
            type: 'movetopage',
            xPct: Number(m.x ?? 0) / pg.width,
            yPct: Number(m.y ?? 0) / pg.height,
            wPct: Number(m.width ?? 0) / pg.width,
            hPct: Number(m.height ?? 0) / pg.height,
            pageId: pg.pageId,
            value: String(m.targetPdfPage ?? ''),
          });
        });

        const drawingList = Array.isArray(rulePage.formdrawing)
          ? rulePage.formdrawing
          : [];

        drawingList.forEach((m: any, index: number) => {
          restoredFormDrawing.push({
            uid: `formdrawing-${constraintPageNo}-${index}-${Date.now()}`,
            id: `formdrawing_${constraintPageNo}_${index + 1}`,
            title: '',
            type: 'formdrawing',
            xPct: Number(m.x ?? 0) / pg.width,
            yPct: Number(m.y ?? 0) / pg.height,
            wPct: Number(m.width ?? 0) / pg.width,
            hPct: Number(m.height ?? 0) / pg.height,
            pageId: pg.pageId,
            value: String(m.value ?? ''),
          });
        });
      });

      // Rule 갱신으로 특수 컴포넌트를 다시 만들 때 기존 uid를 이어받는다.
      // 선택 상태는 uid를 기준으로 관리하므로, 페이지 이동 뒤에도 다중 선택이
      // 풀리지 않는다.
      const previousRuleOnly = prev.filter(
        overlay => overlay.type === 'movetopage' || overlay.type === 'formdrawing'
      );
      const usedPreviousUids = new Set<string>();
      const reuseUid = (overlay: OverlayItem) => {
        const matched = previousRuleOnly.find(previous => {
          if (usedPreviousUids.has(previous.uid)) return false;
          return (
            previous.type === overlay.type &&
            previous.pageId === overlay.pageId &&
            previous.value === overlay.value &&
            Math.abs(previous.xPct - overlay.xPct) < 0.003 &&
            Math.abs(previous.yPct - overlay.yPct) < 0.003 &&
            Math.abs(previous.wPct - overlay.wPct) < 0.003 &&
            Math.abs(previous.hPct - overlay.hPct) < 0.003
          );
        });

        if (!matched) return overlay;
        usedPreviousUids.add(matched.uid);
        return { ...overlay, uid: matched.uid };
      };

      const restored = [
        ...restoredMoveToPage.map(reuseUid),
        ...restoredFormDrawing.map(reuseUid),
      ];
      return [
        ...withoutRestoredRuleOnly.filter(overlay => !usedPreviousUids.has(overlay.uid)),
        ...restored,
      ];
    });
  }, [constraints, pages]);

  // ===== 페이지 경계를 넘는 컴포넌트 이동 =====
  const moveAcrossPages = (
    deltaXPct: number,
    deltaYPct: number,
    scope: 'belowAndNext' | 'selectedOnly'
  ) => {
    const items = selectedInPage();
    if (items.length === 0) return;

    const anchorY = Math.min(...items.map(o => o.yPct));
    const anchorItem = items.find(o => o.yPct === anchorY);
    const currentPageIndex = pages.findIndex(p => p.pageId === currentPageId);
    // 방향키로 한 페이지에서 선택한 항목은 하나의 묶음으로 경계를 넘긴다.
    // 다음 페이지 머리글 영역은 임시로 상단 16%를 제외한다.
    const groupMove = scope === 'selectedOnly' &&
      overlays.filter(o => selected.includes(o.uid)).every(o => o.pageId === currentPageId);
    const groupTop = Math.min(...items.map(o => o.yPct));
    const groupBottom = Math.max(...items.map(o => o.yPct + o.hPct));
    const groupHeight = groupBottom - groupTop;
    let groupPageIndex = currentPageIndex;
    let groupDeltaY = deltaYPct;
    if (groupMove && currentPageIndex >= 0 && deltaYPct !== 0) {
      if (deltaYPct > 0 && groupBottom + deltaYPct > 1 && currentPageIndex < pages.length - 1) {
        groupPageIndex++;
        groupDeltaY = Math.min(0.16, Math.max(0, 1 - groupHeight)) - groupTop;
      } else if (deltaYPct < 0 && groupTop + deltaYPct < 0 && currentPageIndex > 0) {
        groupPageIndex--;
        groupDeltaY = 1 - groupBottom;
      } else {
        groupDeltaY = Math.max(-groupTop, Math.min(1 - groupBottom, deltaYPct));
      }
      if (groupPageIndex !== currentPageIndex) setCurrentPageId(pages[groupPageIndex].pageId);
    }

    // 선택 기준 컴포넌트가 페이지 경계를 넘으면 에디터 화면도 같은 페이지로 이동한다.
    if (!groupMove && anchorItem && currentPageIndex !== -1 && deltaYPct !== 0) {
      let nextAnchorY = anchorItem.yPct + deltaYPct;
      let nextPageIndex = currentPageIndex;

      if (deltaYPct > 0) {
        while (
          nextAnchorY + anchorItem.hPct > 1 &&
          nextPageIndex < pages.length - 1
        ) {
          nextAnchorY -= 1;
          nextPageIndex += 1;
        }
      } else {
        while (nextAnchorY < 0 && nextPageIndex > 0) {
          nextAnchorY += 1;
          nextPageIndex -= 1;
        }
      }

      if (nextPageIndex !== currentPageIndex) {
        setCurrentPageId(pages[nextPageIndex].pageId);
      }
    }

    // const totalPages = getTotalPagesInternal();

    setOverlays(prev => {
      const moved: Array<{
        id: string;
        type: OverlayType;
        fromConstraintPageNo: number;
        toConstraintPageNo: number;
        x?: number;
        y?: number;
        width?: number;
        height?: number;
      }> = [];

      const next = prev.map(o => {
        const curIdx = pages.findIndex(p => p.pageId === currentPageId);
        const ovIdx = pages.findIndex(p => p.pageId === o.pageId);

        const shouldMove =
          scope === 'belowAndNext'
            ? (o.pageId === currentPageId && o.yPct >= anchorY) ||
              ovIdx > curIdx
            // Shift 선택으로 여러 페이지의 컴포넌트를 선택할 수 있으므로,
            // 일반 선택 이동은 현재 페이지에 한정하지 않고 전체 선택 항목을 이동한다.
            : selected.includes(o.uid);

        if (!shouldMove) return o;

        let x = o.xPct + deltaXPct;
        const maxX = 1 - o.wPct;
        x = Math.max(0, Math.min(maxX, x));

        let y = o.yPct + (groupMove ? groupDeltaY : deltaYPct);
        let pageIdx = groupMove ? groupPageIndex : ovIdx;

        if (!groupMove && deltaYPct > 0) {
          while (y + o.hPct > 1 && pageIdx < pages.length - 1) {
            y -= 1;
            pageIdx += 1;
          }
        } else if (!groupMove && deltaYPct < 0) {
          while (y < 0 && pageIdx > 0) {
            y += 1;
            pageIdx -= 1;
          }
        }

        const maxY = 1 - o.hPct;
        y = Math.max(0, Math.min(maxY, y));

        const nextPageId = pages[pageIdx].pageId;
        const fromPage = pages.find(p => p.pageId === o.pageId);
        const toPage = pages[pageIdx];
        const isRuleOnly =
          o.type === 'movetopage' || o.type === 'formdrawing';

        // 일반 컴포넌트는 페이지를 넘을 때만 Rule 소속을 갱신한다.
        // 특수 컴포넌트는 같은 페이지 안에서 방향키로 이동해도 Rule 배열의
        // 좌표가 최신값을 가져야 Rule 복원 effect가 원위치로 덮어쓰지 않는다.
        if (fromPage && toPage && (nextPageId !== o.pageId || isRuleOnly)) {
          moved.push({
            id: String(o.id),
            type: o.type,
            fromConstraintPageNo: fromPage.constraintPageNo,
            toConstraintPageNo: toPage.constraintPageNo,
            ...(isRuleOnly
              ? {
                  x: Math.round(x * toPage.width),
                  y: Math.round(y * toPage.height),
                  width: Math.round(o.wPct * toPage.width),
                  height: Math.round(o.hPct * toPage.height),
                }
              : {}),
          });
        }

        return {
          ...o,
          pageId: nextPageId,
          xPct: x,
          yPct: y,
        };
      });

      // Ctrl 드래그는 pointermove마다 연속 실행된다. 페이지를 넘긴 직후의
      // 이동 정보를 다음 호출의 빈 배열로 덮어쓰지 않도록 누적한다.
      if (moved.length > 0) {
        pendingOverlayPageMovesRef.current = [
          ...pendingOverlayPageMovesRef.current,
          ...moved,
        ];
      }
      return next;
    });
  };

  // Ctrl + 방향키: 선택 기준 아래와 이후 페이지 전체를 이동한다.
  const shiftBelowAndNext = (deltaXPct: number, deltaYPct: number) => {
    moveAcrossPages(deltaXPct, deltaYPct, 'belowAndNext');
  };

  // 일반 방향키: Ctrl 이동과 같은 좌표/페이지 전환 규칙을 쓰되,
  // 실제 이동 대상은 선택한 컴포넌트로만 한정한다.
  const moveSelectedAcrossPages = (deltaXPct: number, deltaYPct: number) => {
    moveAcrossPages(deltaXPct, deltaYPct, 'selectedOnly');
  };

  // Shift + PageUp/PageDown: 드래그로 경계를 넘지 않고 선택 컴포넌트를
  // 인접 페이지로 옮긴다. 정규화 좌표를 그대로 유지해 페이지 전환 과정에서
  // 위치 보정값이 누적되지 않도록 한다.
  const moveSelectedToAdjacentPage = (direction: -1 | 1) => {
    if (!currentPageId) return false;

    const currentPageIndex = pages.findIndex(
      page => page.pageId === currentPageId
    );
    const currentPage = pages[currentPageIndex];
    const targetPage = pages[currentPageIndex + direction];
    const items = selectedInPage();

    if (!currentPage || !targetPage || items.length === 0) return false;

    const selectedUids = new Set(items.map(item => item.uid));

    pushUndoSnapshot();
    pendingOverlayPageMovesRef.current = [
      ...pendingOverlayPageMovesRef.current,
      ...items.map(item => ({
        id: String(item.id),
        type: item.type,
        fromConstraintPageNo: currentPage.constraintPageNo,
        toConstraintPageNo: targetPage.constraintPageNo,
      })),
    ];

    setOverlays(prev =>
      prev.map(item =>
        selectedUids.has(item.uid)
          ? { ...item, pageId: targetPage.pageId }
          : item
      )
    );
    setCurrentPageId(targetPage.pageId);
    return true;
  };

  // ===== 글리프 기반 체크박스 자동 감지 =====
  const autoDetectGlyphCheckboxes = async () => {
    if (!pdfDoc) return;

    const boxes = await detectGlyphBoxesInPdf(pdfDoc, {
      targetChars: ['□', '☐'],
      inflatePx: 2,
      minGlyphHeightPx: 6,
      baseWidth: FIXED_W,
      baseHeight: FIXED_H,
    });

    if (boxes.length === 0) return;

    pushUndoSnapshot();

    const epsilon = 0.002;
    const AUTO_CHECKBOX_SCALE = 0.9;
    const AUTO_CHECKBOX_NUDGE_PCT = 0.00375;

    setOverlays(prev => {
      const next = [...prev];
      const existingIds = new Set(next.map(o => o.id));

      for (const b of boxes) {
        // 감지기의 page는 PDF 원본 페이지 번호다. 복사본도 같은 원본 PDF를
        // 참조하므로 해당 pdfPageNo를 가진 모든 편집 페이지에 배치한다.
        const targetPages = pages.filter(
          p => Number(p.pdfPageNo) === Number(b.page)
        );

        for (const page of targetPages) {
          const pageId = page.pageId;
          const pageSize = getPageSize(pageId);
          const originalSquareSize = Math.min(b.wPct, b.hPct);
          const minSize = 14 / Math.min(pageSize.w, pageSize.h);
          const wPct = Math.min(1, Math.max(minSize, originalSquareSize * AUTO_CHECKBOX_SCALE));
          const hPct = wPct;
          const originalCenterX = b.xPct + originalSquareSize / 2;
          const originalCenterY = b.yPct + originalSquareSize / 2;
          const xPct = Math.max(
            0,
            Math.min(1 - wPct, originalCenterX - wPct / 2 + AUTO_CHECKBOX_NUDGE_PCT)
          );
          const yPct = Math.max(
            0,
            Math.min(1 - hPct, originalCenterY - hPct / 2 + AUTO_CHECKBOX_NUDGE_PCT)
          );

          const exists = next.some(
            o =>
              o.pageId === pageId &&
              o.type === 'checkbox' &&
              Math.abs(o.xPct - xPct) < epsilon &&
              Math.abs(o.yPct - yPct) < epsilon
          );

          if (exists) continue;

          let newId = nextId('checkbox', page.logicalPageIndex);

          while (existingIds.has(newId)) {
            newId = nextId('checkbox', page.logicalPageIndex);
          }
          existingIds.add(newId);

          next.push({
            uid: `checkbox-${Date.now()}-${Math.random()}`,
            id: newId,
            title: newId,
            type: 'checkbox',
            pageId,
            xPct,
            yPct,
            wPct,
            hPct,
            value: 'n',
          });
        }
      }

      return next;
    });
  };

  // ===== 숫자 패턴 기반 circleslash 자동 감지 =====
  const autoDetectCircleSlashByNumber = async () => {
    if (!pdfDoc) return;

    const boxes = await detectProcedureNumberBoxes(pdfDoc, {
      patterns: [/^\d+\.\d+$/, /^\d+\.\d+\.\d+$/],
      place: 'left',
      inflatePx: 2,
      minTextHeightPx: 6,
      baseWidth: FIXED_W,
      baseHeight: FIXED_H,
    });

    if (boxes.length === 0) return;

    const uniqueBoxes = Array.from(
      new Map(
        boxes.map(b => [
          `${b.page}-${b.text}-${b.xPct.toFixed(4)}-${b.yPct.toFixed(4)}`,
          b,
        ])
      ).values()
    );

    pushUndoSnapshot();

    const epsilon = 0.002;

    setOverlays(prev => {
      const next = [...prev];
      const existingIds = new Set(next.map(o => o.id));

      for (const b of uniqueBoxes) {
        const targetPages = pages.filter(
          p => Number(p.pdfPageNo) === Number(b.page)
        );

        for (const page of targetPages) {
          const x = Math.max(0, Math.min(1 - b.wPct, b.xPct));
          const y = Math.max(0, Math.min(1 - b.hPct, b.yPct));

          const exists = next.some(
            o =>
              o.pageId === page.pageId &&
              o.type === 'circleslash' &&
              o.title === b.text &&
              Math.abs(o.xPct - x) < epsilon &&
              Math.abs(o.yPct - y) < epsilon
          );

          if (exists) continue;

          let newId = nextId('circleslash', page.logicalPageIndex);
          while (existingIds.has(newId)) {
            newId = nextId('circleslash', page.logicalPageIndex);
          }
          existingIds.add(newId);

          next.push({
            uid: `circleslash-${Date.now()}-${Math.random()}`,
            id: newId,
            title: b.text,
            type: 'circleslash',
            pageId: page.pageId,
            xPct: x,
            yPct: y,
            wPct: b.wPct,
            hPct: b.hPct,
            value: '',
          });
        }
      }

      return next;
    });
  };

  // ===== Selection / 마퀴 / 그룹 드래그 - 마우스 핸들러 =====

  const onInnerMouseDown: React.MouseEventHandler<HTMLDivElement> = e => {
    if (!innerRef.current) return;
    const r = innerRef.current.getBoundingClientRect();
    const s = scale || 1;
    const x = (e.clientX - r.left) / s;
    const y = (e.clientY - r.top) / s;
    marqueeStartRef.current = { x, y };
    setMarquee({ x, y, w: 0, h: 0 });
    setIsMarquee(true);
    if (!(e.shiftKey || e.ctrlKey || e.metaKey)) setSelected([]);
  };

  const onInnerMouseMove: React.MouseEventHandler<HTMLDivElement> = e => {
    if (!isMarquee || !marqueeStartRef.current || !innerRef.current) return;
    const r = innerRef.current.getBoundingClientRect();
    const s = scale || 1;
    const x = (e.clientX - r.left) / s;
    const y = (e.clientY - r.top) / s;
    const x0 = Math.min(marqueeStartRef.current.x, x);
    const y0 = Math.min(marqueeStartRef.current.y, y);
    const w = Math.abs(x - marqueeStartRef.current.x);
    const h = Math.abs(y - marqueeStartRef.current.y);
    setMarquee({ x: x0, y: y0, w, h });
  };

  const rectsIntersect = (
    a: { x: number; y: number; w: number; h: number },
    b: { x: number; y: number; w: number; h: number }
  ) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

  const onInnerMouseUp: React.MouseEventHandler<HTMLDivElement> = () => {
    if (!isMarquee) return;
    setIsMarquee(false);
    marqueeStartRef.current = null;
    if (marquee.w < 3 && marquee.h < 3) return;
    const newly = overlays
      .filter(o => o.pageId === currentPageId)
      .filter(o => {
        const r = toPx(o);
        return rectsIntersect({ x: r.x, y: r.y, w: r.w, h: r.h }, marquee);
      })
      .map(o => o.uid);
    setSelected(prev => Array.from(new Set([...prev, ...newly])));
  };

  const onOverlayMouseDown = (e: MouseEvent, uid: string) => {
    e.stopPropagation();
    setIsMarquee(false);
    marqueeStartRef.current = null;
    setMarquee({ x: 0, y: 0, w: 0, h: 0 });

    const multi =
      (e as MouseEvent).shiftKey ||
      (e as MouseEvent).ctrlKey ||
      (e as MouseEvent).metaKey;

    setSelected(prev => {
      const has = prev.includes(uid);
      return multi
        ? has
          ? prev.filter(id => id !== uid)
          : [...prev, uid]
        : has
          ? prev
          : [uid];
    });
  };

  const onOverlayDragStart = (uid: string, e: any, d: any) => {
    const sel = selected.includes(uid) ? selected : [uid];
    const startPxByUid: Record<string, { x: number; y: number }> = {};
    overlays
      .filter(o => o.pageId === currentPageId && sel.includes(o.uid))
      .forEach(o => {
        const { x, y } = toPx(o);
        startPxByUid[o.uid] = { x, y };
      });

    dragUndoSnapshotRef.current = overlays.map(o => ({ ...o }));

    const isCascade =
      (e as MouseEvent)?.ctrlKey || (e as MouseEvent)?.metaKey || false;

    groupDragRef.current = {
      active: true,
      cascade: isCascade,
      anchorUid: uid,
      startPxByUid,
      startAnchorPx: { x: d.x, y: d.y },
      lastDx: 0,
      lastDy: 0,
    };
  };

  const onOverlayDrag = (uid: string, _e: any, d: any) => {
    const st = groupDragRef.current;
    if (!st.active || !st.startAnchorPx) return;

    const dx = d.x - st.startAnchorPx.x;
    const dy = d.y - st.startAnchorPx.y;

    if (st.cascade) {
      const deltaDx = dx - st.lastDx;
      const deltaDy = dy - st.lastDy;
      if (deltaDx === 0 && deltaDy === 0) return;

      st.lastDx = dx;
      st.lastDy = dy;

      if (!currentPageId) return;
      const PB = getPageSize(currentPageId);
      const deltaXPct = PB.w > 0 ? deltaDx / PB.w : 0;
      const deltaYPct = PB.h > 0 ? deltaDy / PB.h : 0;

      shiftBelowAndNext(deltaXPct, deltaYPct);
      return;
    }

    const sel = selected.includes(uid) ? selected : [uid];
    setOverlays(prev =>
      prev.map(o => {
        if (o.pageId !== currentPageId || !sel.includes(o.uid)) return o;
        const PB = getPageSize(o.pageId);
        const start = st.startPxByUid[o.uid] || toPx(o);
        const nx = start.x + dx;
        const ny = start.y + dy;

        const sW = isSquareType(o.type) ? Math.min(o.wPct, o.hPct) : o.wPct;
        const sH = isSquareType(o.type) ? Math.min(o.wPct, o.hPct) : o.hPct;

        const w = sW * PB.w;
        const h = sH * PB.h;

        const clampedX = Math.max(0, Math.min(PB.w - w, nx));
        const clampedY = Math.max(0, Math.min(PB.h - h, ny));

        return {
          ...o,
          xPct: clampedX / PB.w,
          yPct: clampedY / PB.h,
        };
      })
    );
  };

  const onOverlayDragStop = () => {
    if (dragUndoSnapshotRef.current) {
      pushUndoSnapshot(dragUndoSnapshotRef.current);
      dragUndoSnapshotRef.current = null;
    }

    groupDragRef.current = {
      active: false,
      cascade: false,
      anchorUid: null,
      startPxByUid: {},
      startAnchorPx: null,
      lastDx: 0,
      lastDy: 0,
    };
  };

  // ===== Keyboard Shortcuts =====
  // - Ctrl/⌘ + Z/Y/C/V/D/A, Delete, 방향키, Ctrl+방향키(shiftBelowAndNext) 등
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target.isContentEditable
        ) {
          return;
        }
      }

      const hasCtrl = e.ctrlKey || e.metaKey;
      const hasShift = e.shiftKey;
      const hasAlt = e.altKey;

      // 오버레이를 숨긴 뒤 선택한 PDF 원문은 컴포넌트 단축키(Ctrl+C)가
      // 가로채지 않도록 브라우저의 기본 복사 동작으로 넘긴다.
      const pdfTextLayer = textLayerRef.current;
      const nativeSelection = window.getSelection();
      const hasPdfTextSelection =
        !isOverlayVisible &&
        !!pdfTextLayer &&
        !!nativeSelection &&
        !nativeSelection.isCollapsed &&
        Array.from({ length: nativeSelection.rangeCount }).some((_, index) =>
          pdfTextLayer.contains(
            nativeSelection.getRangeAt(index).commonAncestorContainer
          )
        );

      if (hasPdfTextSelection && hasCtrl && e.key.toLowerCase() === 'c') {
        return;
      }

      const inPage = overlays.filter(o => o.pageId === currentPageId);

      const selectedInCurrentPage = inPage.filter(o =>
        selected.includes(o.uid)
      );

      if (hasShift && e.key === 'PageUp') {
        if (selectedInCurrentPage.length > 0) {
          moveSelectedToAdjacentPage(-1);
        } else {
          goPrevPage();
        }
        e.preventDefault();
        return;
      }

      if (hasShift && e.key === 'PageDown') {
        if (selectedInCurrentPage.length > 0) {
          moveSelectedToAdjacentPage(1);
        } else {
          goNextPage();
        }
        e.preventDefault();
        return;
      }

      if (e.key === 'PageUp') {
        goPrevPage();
        e.preventDefault();
        return;
      }

      if (e.key === 'PageDown') {
        goNextPage();
        e.preventDefault();
        return;
      }

      if (e.key === 'Home') {
        goToPage(1);
        e.preventDefault();
        return;
      }

      if (e.key === 'End') {
        goToPage(getTotalPagesInternal());
        e.preventDefault();
        return;
      }

      // 선택된 컴포넌트가 없을 때만 좌우 방향키로 페이지 이동
      // 필요 없으면 ENABLE_ARROW_PAGE_NAVIGATION 값을 false로 변경
      if (
        ENABLE_ARROW_PAGE_NAVIGATION &&
        selectedInCurrentPage.length === 0 &&
        !hasCtrl &&
        !hasShift &&
        !hasAlt
      ) {
        if (e.key === 'ArrowLeft') {
          goPrevPage();
          e.preventDefault();
          return;
        }

        if (e.key === 'ArrowRight') {
          goNextPage();
          e.preventDefault();
          return;
        }
      }

      // Undo / Redo
      if (hasCtrl && !hasShift && e.key.toLowerCase() === 'z') {
        undo();
        e.preventDefault();
        return;
      }
      if (hasCtrl && hasShift && e.key.toLowerCase() === 'z') {
        redo();
        e.preventDefault();
        return;
      }
      if (hasCtrl && e.key.toLowerCase() === 'y') {
        redo();
        e.preventDefault();
        return;
      }

      // Copy
      if (hasCtrl && e.key.toLowerCase() === 'c') {
        const copied = inPage
          .filter(o => selected.includes(o.uid))
          .map(o => ({ ...o }));
        if (!copied.length) return;
        clipboardRef.current = copied;
        const sourcePageNo = pages.find(p => p.pageId === currentPageId)?.constraintPageNo;
        const sourceRules = constraints?.pages?.find((p: any) => Number(p.constraintPageNo) === Number(sourcePageNo))?.components;
        clipboardRulesRef.current = sourcePageNo == null ? null : {
          sourcePageNo,
          rules: JSON.parse(JSON.stringify(Array.isArray(sourceRules) ? sourceRules : [])),
          sourceIds: overlays.map(o => String(o.id)),
        };
        try {
          localStorage.setItem(sharedClipboardKey, JSON.stringify({
            version: 1,
            items: copied,
            rules: clipboardRulesRef.current,
            pageSize: getPageSize(currentPageId ?? undefined),
          }));
        } catch (error) {
          console.warn('[Editor] 창 간 컴포넌트 복사 실패', error);
        }
        e.preventDefault();
        return;
      }

      // Paste
      if (hasCtrl && e.key.toLowerCase() === 'v') {
        let src = clipboardRef.current || [];
        let copiedRules = clipboardRulesRef.current;
        let sourceSize: { w: number; h: number } | null = null;
        try {
          const raw = localStorage.getItem(sharedClipboardKey);
          if (raw) {
            const shared = JSON.parse(raw);
            if (shared.version === 1 && Array.isArray(shared.items) && shared.items.length) {
              src = shared.items;
              copiedRules = shared.rules;
              sourceSize = shared.pageSize;
            }
          }
        } catch (error) {
          console.warn('[Editor] 창 간 컴포넌트 읽기 실패', error);
        }
        if (src.length === 0) return;
        if (!currentPageId) return;
        const pg = pages.find(p => p.pageId === currentPageId);
        if (!pg) return;
        pushUndoSnapshot();
        const offsetPx = 12;
        const PB = getPageSize(currentPageId);
        const created: OverlayItem[] = [];
        src.forEach(s => {
            const r = sourceSize && sourceSize.w > 0 && sourceSize.h > 0
              ? { x: s.xPct * sourceSize.w, y: s.yPct * sourceSize.h, w: s.wPct * sourceSize.w, h: s.hPct * sourceSize.h }
              : toPx(s);
            const nx = Math.min(Math.max(0, r.x + offsetPx), PB.w - r.w);
            const ny = Math.min(Math.max(0, r.y + offsetPx), PB.h - r.h);
            created.push({
              ...s,
              uid: `${s.type}-${Date.now()}-${Math.random()}`,
              id: nextId(s.type, pg.logicalPageIndex),
              title: s.title ?? '',
              pageId: currentPageId,
              xPct: nx / PB.w,
              yPct: ny / PB.h,
            });
        });
        const idMap = Object.fromEntries(src.map((item, index) => [item.id, created[index].id]));
        setOverlays(prev => [...prev, ...created]);
        setSelected(created.map(c => c.uid));
        if (copiedRules) {
          const entry = props.onPasteComponentRules?.({
            sourcePageNo: copiedRules.sourcePageNo,
            targetPageNo: pg.constraintPageNo,
            idMap,
            rules: copiedRules.rules,
            sourceIds: copiedRules.sourceIds ?? [],
          });
          const snapshot = undoStack.current[undoStack.current.length - 1];
          if (entry && snapshot) pasteHistory.current.set(snapshot, entry);
        }
        e.preventDefault();
        return;
      }

      // Duplicate
      if (hasCtrl && e.key.toLowerCase() === 'd') {
        if (!currentPageId) return;
        const pg = pages.find(p => p.pageId === currentPageId);
        if (!pg) return;
        const src = inPage.filter(o => selected.includes(o.uid));
        if (src.length === 0) return;
        pushUndoSnapshot();
        const offsetPx = 12;
        const PB = getPageSize(currentPageId);
        setOverlays(prev => {
          const created: OverlayItem[] = [];
          src.forEach(s => {
            const r = toPx(s);
            const nx = Math.min(Math.max(0, r.x + offsetPx), PB.w - r.w);
            const ny = Math.min(Math.max(0, r.y + offsetPx), PB.h - r.h);
            created.push({
              ...s,
              uid: `${s.type}-${Date.now()}-${Math.random()}`,
              id: nextId(s.type, pg.logicalPageIndex),
              title: s.title ?? '',
              pageId: currentPageId,
              xPct: nx / PB.w,
              yPct: ny / PB.h,
            });
          });
          setSelected(created.map(c => c.uid));
          return [...prev, ...created];
        });
        e.preventDefault();
        return;
      }

      // Select All
      if (hasCtrl && e.key.toLowerCase() === 'a') {
        setSelected(inPage.map(o => o.uid));
        e.preventDefault();
        return;
      }

      // 컴포넌트 삭제는 Delete 키로만 수행한다.
      if (e.key === 'Delete') {
        if (selected.length === 0) return;

        const deletedIds = overlays
          .filter(o => selected.includes(o.uid))
          .map(o => o.id)
          .filter(Boolean)
          .map(String);

        pushUndoSnapshot();
        setOverlays(prev => prev.filter(o => !selected.includes(o.uid)));
        setSelected([]);

        if (deletedIds.length > 0) {
          const currentPage = pages.find(p => p.pageId === currentPageId);

          onDeleteOverlayIds?.(deletedIds, {
            constraintPageNo: currentPage?.constraintPageNo,
          });
        }

        e.preventDefault();
        return;
      }

      const isArrowKey =
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight';
      if (!isArrowKey) return;

      const hasSelectedInPage = selectedInCurrentPage.length > 0;
      if (!hasSelectedInPage) return;

      // 단일 이동
      if (!hasCtrl) {
        const baseStep = 0.005;
        const altStep = 0.001;
        let step = baseStep;

        if (hasAlt && hasShift) step = altStep * 0.5;
        else if (hasAlt) step = altStep;
        else if (hasShift) step = baseStep * 0.25;

        pushUndoSnapshot();

        let dx = 0;
        let dy = 0;
        if (e.key === 'ArrowLeft') dx = -step;
        if (e.key === 'ArrowRight') dx = step;
        if (e.key === 'ArrowUp') dy = -step;
        if (e.key === 'ArrowDown') dy = step;

        moveSelectedAcrossPages(dx, dy);

        e.preventDefault();
        return;
      }

    // Ctrl + 방향키 → 아래줄 + 이후 페이지 전체 이동 (배치 틀어짐으로 임시 비활성화)
    /*
      const coarseStep = 0.02;
      const mediumStep = 0.005;
      const ultraFineStep = 0.001;

      let globalStep = coarseStep;
      if (hasShift && hasAlt) globalStep = ultraFineStep;
      else if (hasShift) globalStep = mediumStep;

      let dx = 0;
      let dy = 0;
      if (e.key === 'ArrowDown') dy = globalStep;
      if (e.key === 'ArrowUp') dy = -globalStep;
      if (e.key === 'ArrowRight') dx = globalStep;
      if (e.key === 'ArrowLeft') dx = -globalStep;

      if (dx !== 0 || dy !== 0) {
        pushUndoSnapshot();
        shiftBelowAndNext(dx, dy);
        e.preventDefault();
      }
     */
    };

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, overlays, currentPageId, isOverlayVisible]);

  // ===== 정렬 / 분배 / 크기조정 =====

  const alignLeft = () => {
    const items = selectedInPage();
    if (items.length < 2) return;
    pushUndoSnapshot();
    const minL = Math.min(...items.map(o => toPx(o).x));
    items.forEach(o => {
      const r = toPx(o);
      applyPos(o.uid, minL, r.y);
    });
  };

  const alignRight = () => {
    const items = selectedInPage();
    if (items.length < 2) return;
    pushUndoSnapshot();
    const maxR = Math.max(
      ...items.map(o => {
        const r = toPx(o);
        return r.x + r.w;
      })
    );
    items.forEach(o => {
      const r = toPx(o);
      applyPos(o.uid, maxR - r.w, r.y);
    });
  };

  const alignHCenter = () => {
    const items = selectedInPage();
    if (items.length < 2) return;
    pushUndoSnapshot();
    const minL = Math.min(...items.map(o => toPx(o).x));
    const maxR = Math.max(
      ...items.map(o => {
        const r = toPx(o);
        return r.x + r.w;
      })
    );
    const center = (minL + maxR) / 2;
    items.forEach(o => {
      const r = toPx(o);
      applyPos(o.uid, center - r.w / 2, r.y);
    });
  };

  const alignTop = () => {
    const items = selectedInPage();
    if (items.length < 2) return;
    pushUndoSnapshot();
    const minT = Math.min(...items.map(o => toPx(o).y));
    items.forEach(o => {
      const r = toPx(o);
      applyPos(o.uid, r.x, minT);
    });
  };

  const alignBottom = () => {
    const items = selectedInPage();
    if (items.length < 2) return;
    pushUndoSnapshot();
    const maxB = Math.max(
      ...items.map(o => {
        const r = toPx(o);
        return r.y + r.h;
      })
    );
    items.forEach(o => {
      const r = toPx(o);
      applyPos(o.uid, r.x, maxB - r.h);
    });
  };

  const alignVCenter = () => {
    const items = selectedInPage();
    if (items.length < 2) return;
    pushUndoSnapshot();
    const minT = Math.min(...items.map(o => toPx(o).y));
    const maxB = Math.max(
      ...items.map(o => {
        const r = toPx(o);
        return r.y + r.h;
      })
    );
    const center = (minT + maxB) / 2;
    items.forEach(o => {
      const r = toPx(o);
      applyPos(o.uid, r.x, center - r.h / 2);
    });
  };

  const distributeHorizontally = () => {
    const items = selectedInPage();
    if (items.length < 3) return;
    pushUndoSnapshot();
    const sorted = [...items].sort(
      (a, b) => toPx(a).x + toPx(a).w / 2 - (toPx(b).x + toPx(b).w / 2)
    );
    const centers = sorted.map(o => toPx(o).x + toPx(o).w / 2);
    const minC = centers[0];
    const maxC = centers[centers.length - 1];
    const step = (maxC - minC) / (centers.length - 1);
    sorted.forEach((o, i) => {
      if (i === 0 || i === sorted.length - 1) return;
      const r = toPx(o);
      const cx = minC + step * i;
      applyPos(o.uid, cx - r.w / 2, r.y);
    });
  };

  const distributeVertically = () => {
    const items = selectedInPage();
    if (items.length < 3) return;
    pushUndoSnapshot();
    const sorted = [...items].sort(
      (a, b) => toPx(a).y + toPx(a).h / 2 - (toPx(b).y + toPx(b).h / 2)
    );
    const centers = sorted.map(o => toPx(o).y + toPx(o).h / 2);
    const minC = centers[0];
    const maxC = centers[centers.length - 1];
    const step = (maxC - minC) / (centers.length - 1);
    sorted.forEach((o, i) => {
      if (i === 0 || i === sorted.length - 1) return;
      const r = toPx(o);
      const cy = minC + step * i;
      applyPos(o.uid, r.x, cy - r.h / 2);
    });
  };

  const resizeSelected = (factor: number) => {
    const items = overlays.filter(
      o => o.pageId === currentPageId && selected.includes(o.uid)
    );
    if (items.length === 0) return;
    pushUndoSnapshot();

    const minPx = 14;

    setOverlays(prev =>
      prev.map(o => {
        if (o.pageId !== currentPageId || !selected.includes(o.uid)) return o;
        const PB = getPageSize(o.pageId);

        if (isSquareType(o.type)) {
          const s = Math.min(o.wPct, o.hPct);
          let newS = s * factor;
          const minBase = minPx / Math.min(PB.w, PB.h);
          newS = Math.max(minBase, newS);
          newS = Math.min(1, newS);

          const cx = o.xPct + s / 2;
          const cy = o.yPct + s / 2;
          let nx = cx - newS / 2;
          let ny = cy - newS / 2;
          nx = Math.max(0, Math.min(1 - newS, nx));
          ny = Math.max(0, Math.min(1 - newS, ny));
          return { ...o, xPct: nx, yPct: ny, wPct: newS, hPct: newS };
        }

        const r = toPx(o);
        let newW = r.w * factor;
        let newH = r.h * factor;

        newW = Math.max(minPx, newW);
        newH = Math.max(minPx, newH);

        let nx = r.x + r.w / 2 - newW / 2;
        let ny = r.y + r.h / 2 - newH / 2;

        nx = Math.max(0, Math.min(PB.w - newW, nx));
        ny = Math.max(0, Math.min(PB.h - newH, ny));

        const wPct = newW / PB.w;
        const hPct = newH / PB.h;
        const xPct = nx / PB.w;
        const yPct = ny / PB.h;
        return {
          ...o,
          xPct: Math.max(0, Math.min(1 - wPct, xPct)),
          yPct: Math.max(0, Math.min(1 - hPct, yPct)),
          wPct,
          hPct,
        };
      })
    );
  };
  const resizeSelectedAxis = (axis: 'width' | 'height', factor: number) => {
    const items = overlays.filter(
      o => o.pageId === currentPageId && selected.includes(o.uid)
    );

    if (items.length === 0) return;

    pushUndoSnapshot();

    const minPx = 14;

    setOverlays(prev =>
      prev.map(o => {
        if (o.pageId !== currentPageId || !selected.includes(o.uid)) return o;

        if (isSquareType(o.type)) {
          return o;
        }

        const PB = getPageSize(o.pageId);
        const r = toPx(o);

        let newW = r.w;
        let newH = r.h;

        if (axis === 'width') {
          newW = Math.max(minPx, r.w * factor);
        }

        if (axis === 'height') {
          newH = Math.max(minPx, r.h * factor);
        }

        newW = Math.min(PB.w, newW);
        newH = Math.min(PB.h, newH);

        let nx = r.x + r.w / 2 - newW / 2;
        let ny = r.y + r.h / 2 - newH / 2;

        nx = Math.max(0, Math.min(PB.w - newW, nx));
        ny = Math.max(0, Math.min(PB.h - newH, ny));

        const wPct = newW / PB.w;
        const hPct = newH / PB.h;
        const xPct = nx / PB.w;
        const yPct = ny / PB.h;

        return {
          ...o,
          xPct: Math.max(0, Math.min(1 - wPct, xPct)),
          yPct: Math.max(0, Math.min(1 - hPct, yPct)),
          wPct,
          hPct,
        };
      })
    );
  };
  // ===== 문서키 변경 =====

  const changeDocKey = () => {
    const key = prompt('문서키(4~6자리 영숫자):', docKey) || docKey;
    const v = (key.match(/[A-Za-z0-9]+/g)?.join('') || docKey).slice(0, 6);
    onChangeDocKey?.(v);
    resetSeqRef();
    alert(`문서키=${v} / 채번 초기화됨`);
  };

  // ===== 페이지 이동 =====

  const goPrevPage = () => {
    setCurrentPageId(pid => {
      if (!pid) return pid;
      const idx = pages.findIndex(p => p.pageId === pid);
      if (idx <= 0) return pid;
      return pages[idx - 1].pageId;
    });
  };

  const goNextPage = () => {
    setCurrentPageId(pid => {
      if (!pid) return pid;
      const idx = pages.findIndex(p => p.pageId === pid);
      if (idx === -1 || idx >= pages.length - 1) return pid;
      return pages[idx + 1].pageId;
    });
  };

  const goToPage = (logicalPageIndex: number) => {
    const target = pages.find(p => p.logicalPageIndex === logicalPageIndex);
    if (target) setCurrentPageId(target.pageId);
  };

  const getPageInfo = () => ({
    currentPage:
      pages.find(p => p.pageId === currentPageId)?.logicalPageIndex ?? 1,
    totalPages: getTotalPagesInternal(),
  });

  // ===== ref 노출 (useImperativeHandle) =====

  const _loadPdfFile = (f: File) => {
    setFile(f);
    setOverlays([]);
    setSelected([]);
    clearHistory();
  };

  useImperativeHandle(ref, () => ({
    // 기존 파일 로드
    loadPdfFile: _loadPdfFile,

    // URL 로드 (서버/로컬 분기용)
    loadPdfFromUrl: async (url: string) => {
      const res = await fetch(url);
      const blob = await res.blob();

      const file = new File([blob], 'form.pdf', {
        type: 'application/pdf',
      });

      _loadPdfFile(file);
    },
    restoreFromJson,
    downloadJson,
    downloadJsonAs,
    downloadJsonCreate,
    changeDocKey,
    addOverlay,
    clearPage,
    clearAll,
    alignLeft,
    alignHCenter,
    alignRight,
    alignTop,
    alignVCenter,
    alignBottom,
    distributeHorizontally,
    distributeVertically,
    resizeSelectedPlus: () => resizeSelected(1.1),
    resizeSelectedMinus: () => resizeSelected(0.9),
    resizeSelectedWidthPlus: () => resizeSelectedAxis('width', 1.1),
    resizeSelectedWidthMinus: () => resizeSelectedAxis('width', 0.9),
    resizeSelectedHeightPlus: () => resizeSelectedAxis('height', 1.1),
    resizeSelectedHeightMinus: () => resizeSelectedAxis('height', 0.9),
    shiftBelowAndNext,
    autoDetectGlyphCheckboxes,
    autoDetectCircleSlashByNumber,
    goPrevPage,
    goNextPage,
    goToPage,
    getPageInfo,
    copyCurrentPage,
    copyPageRange,
    deleteCurrentPage,
    getSelectedOverlayIds: () =>
      selected
        .map(uid => overlays.find(o => o.uid === uid)?.id)
        .filter((id): id is string => !!id),
    getSelectedOverlays: () =>
      selected
        .map(uid => overlays.find(o => o.uid === uid))
        .filter((overlay): overlay is OverlayItem => !!overlay),
    // getAllCircleSlashTitles: () =>
    //   overlays.filter(o => o.type === 'circleslash').map(o => o.title),
    getAllCircleSlashItems: () =>
      overlays
        .filter(o => o.type === 'circleslash')
        .map(o => ({
          id: o.id,
          title: o.title,
        })),

    getSelectedOverlay: () => {
      if (selected.length !== 1) return null;
      return overlays.find(o => o.uid === selected[0]) ?? null;
    },

    updateOverlayByUid: (uid: string, patch: Partial<OverlayItem>) => {
      setOverlays(prev =>
        prev.map(o =>
          o.uid === uid
            ? {
                ...o,
                ...patch,
              }
            : o
        )
      );
    },

    updateSelectedOverlay: (patch: Partial<OverlayItem>) => {
      if (selected.length !== 1) return;

      const uid = selected[0];

      setOverlays(prev =>
        prev.map(o =>
          o.uid === uid
            ? {
                ...o,
                ...patch,
              }
            : o
        )
      );
    },
    exportToJsonString() {
      const json = buildTemplateJson();
      return json ? JSON.stringify(json) : '';
    },
    exportRuleJsonString() {
      const json = buildRuleJson();
      return json ? JSON.stringify(json) : '';
    },
    restoreFromJsonString(json: string) {
      const file = new File([json], 'overlay.json', {
        type: 'application/json',
      });
      restoreFromJson(file);
    },

    exportFullState() {
      return {
        pages: JSON.parse(JSON.stringify(pages)),
        overlays: JSON.parse(JSON.stringify(overlays)),
        currentPageId,
      };
    },

    restoreFullState(state) {
      setPages(state.pages);
      setOverlays(state.overlays);
      setCurrentPageId(state.currentPageId);
    },
  }));

  // ===== 렌더링 (return JSX) =====
  // - 오버레이 placeholder 내용 + 전체 JSX 구조

  // 오버레이 표시용 (에디터: placeholder)
  const renderOverlayContent = (ov: OverlayItem) => {
    const base: React.CSSProperties = {
      width: '100%',
      height: '100%',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      fontSize: 12,
      color: '#333',
      textAlign: 'center',
      background: 'rgba(255,255,255,0.3)',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      pointerEvents: 'none',
    };

    // checkbox / circleslash 는 특수 처리
    if (ov.type === 'checkbox') {
      return (
        <div
          style={{
            width: '100%',
            height: '100%',
            boxSizing: 'border-box',
            border: '1.5px solid #c4b5fd',
            background: 'rgba(255,255,255,0.2)',
            pointerEvents: 'none',
          }}
        />
      );
    }

    if (ov.type === 'circleslash') {
      return (
        <div style={{ ...base, padding: 0 }}>
          <svg viewBox="0 0 100 100" width="100%" height="100%">
            <g transform="translate(12,12)">
              <circle
                cx="38"
                cy="38"
                r="32"
                fill="none"
                stroke="currentColor"
                strokeWidth="8"
              />
              <line
                x1="12"
                y1="64"
                x2="64"
                y2="12"
                stroke="currentColor"
                strokeWidth="10"
              />
            </g>
          </svg>
        </div>
      );
    }

    if (ov.type === 'movetopage') {
      return (
        <div
          style={{
            ...base,
            background: 'rgba(59, 130, 246, 0.14)',
            color: '#1d4ed8',
            fontSize: 11,
            fontWeight: 700,
          }}
        >
          이동: {ov.value || '?'}p
        </div>
      );
    }

    if (ov.type === 'formdrawing') {
      return (
        <div
          style={{
            ...base,
            background: 'rgba(16, 185, 129, 0.14)',
            color: '#047857',
            fontSize: 11,
            fontWeight: 700,
          }}
        >
          도면조회: {ov.value || '?'}
        </div>
      );
    }

    const majorType = getMajorType(ov.type);
    const meta =
      ov.type === 'calendar'
        ? getCalendarPreview(ov.option)
        : (OVERLAY_PREVIEW[ov.type] ?? {
            label: majorType
              ? OVERLAY_PREVIEW_MAJOR[majorType].defaultLabel
              : String(ov.type),
          });

    return (
      <div style={base}>
        {meta.icon && <span style={{ marginRight: 4 }}>{meta.icon}</span>}
        {String(meta.label ?? '').replace(/\n/g, ' ')}
      </div>
    );
  };

  // 실제 JSX 렌더링
  return (
    <div className="flex items-start justify-start">
      {pdfDoc ? (
        <div
          onContextMenu={e => {
            // 오버레이 편집 중에는 PDF 빈 영역의 기본 메뉴를 막는다. 오버레이를
            // 숨긴 텍스트 선택 모드에서는 기본 우클릭 '복사' 메뉴를 그대로 쓴다.
            if (!isOverlayVisible) return;
            e.preventDefault();
          }}
          style={{
            position: 'relative',
            width: pageBox.w,
            height: pageBox.h,
            background: '#fff',
            boxShadow: '0 4px 12px rgba(0,0,0,0.18)',
            borderRadius: 8,
            border: '1px solid rgba(148,163,184,0.6)',
          }}
        >
          <canvas
            ref={canvasRef}
            style={{
              width: '100%',
              height: '100%',
              display: 'block',
              borderRadius: 8,
            }}
          />

          {/* 원본 PDF 텍스트 선택·복사용 레이어. 오버레이 숨김 상태에서만 마우스 이벤트를 받는다. */}
          <div
            ref={textLayerRef}
            className="textLayer"
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 1,
              borderRadius: 8,
              pointerEvents: isOverlayVisible ? 'none' : 'auto',
              userSelect: isOverlayVisible ? 'none' : 'text',
              cursor: isOverlayVisible ? 'default' : 'text',
            }}
          />

          {/* 오버레이 */}
          <div
            ref={innerRef}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              width: pageBox.w,
              height: pageBox.h,
              zIndex: 2,
              // 오버레이를 숨긴 상태에서는 텍스트 레이어가 마우스 드래그를 받아
              // PDF 원문을 선택·복사할 수 있다.
              pointerEvents: isOverlayVisible ? 'auto' : 'none',
            }}
            onMouseDown={onInnerMouseDown}
            onMouseMove={onInnerMouseMove}
            onMouseUp={onInnerMouseUp}
          >
            {isOverlayVisible &&
              overlays
                .filter(o => o.pageId === currentPageId)
                .map(ov => {
                  const r = toPx(ov);
                  const isSel = selected.includes(ov.uid);
                  const isIdKeyActive = activeIdKeyOverlayUid === ov.uid;
                  const isSquare = isSquareType(ov.type);
                  const isTextboxType = (t: OverlayType) =>
                    t.startsWith('textbox');
                  return (
                    <Rnd
                      key={ov.uid}
                      size={{ width: r.w, height: r.h }}
                      position={{ x: r.x, y: r.y }}
                      bounds="parent"
                      scale={scale}
                      lockAspectRatio={isSquare ? 1 : undefined}
                      minWidth={isSquare ? 1 : 20}
                      minHeight={
                        isTextboxType(ov.type) ? 15 : isSquare ? 1 : 15
                      }
                      enableResizing={
                        isSquare
                          ? false
                          : {
                              top: true,
                              right: true,
                              bottom: true,
                              left: true,
                              topRight: true,
                              bottomRight: true,
                              bottomLeft: true,
                              topLeft: true,
                            }
                      }
                      onMouseDown={e =>
                        onOverlayMouseDown(e as unknown as MouseEvent, ov.uid)
                      }
                      onDragStart={(e, d) => onOverlayDragStart(ov.uid, e, d)}
                      onDrag={(e, d) => onOverlayDrag(ov.uid, e, d)}
                      onDragStop={onOverlayDragStop}
                      onResizeStop={(_e, _dir, el, _delta, pos) =>
                        applyRect(
                          ov.uid,
                          pos.x,
                          pos.y,
                          el.offsetWidth,
                          el.offsetHeight
                        )
                      }
                      style={{
                        border: isIdKeyActive
                          ? '2px solid #f97316'
                          : isSel
                            ? '2px solid #1e90ff'
                            : '1px dashed #d33',

                        background: isIdKeyActive
                          ? 'rgba(249,115,22,0.16)'
                          : isSel
                            ? 'rgba(30,144,255,0.12)'
                            : 'rgba(255,0,0,0.06)',

                        boxShadow: isIdKeyActive
                          ? '0 0 0 3px rgba(249,115,22,0.25)'
                          : undefined,

                        zIndex: isIdKeyActive ? 50 : isSel ? 40 : undefined,

                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        overflow: 'visible',
                        boxSizing: 'border-box',
                      }}
                    >
                      <div
                        style={{
                          position: 'relative',
                          width: '100%',
                          height: '100%',
                        }}
                        onDoubleClick={e => {
                          e.preventDefault();
                          e.stopPropagation();

                          if (
                            ov.type === 'movetopage' ||
                            ov.type === 'formdrawing'
                          ) {
                            editSpecialOverlayValue(ov);
                            return;
                          }

                          onDoubleClickOverlayId?.(`"${ov.id}"`);
                        }}
                        onContextMenu={e => {
                          e.preventDefault();
                          e.stopPropagation();

                          if (
                            ov.type === 'movetopage' ||
                            ov.type === 'formdrawing'
                          ) {
                            editSpecialOverlayValue(ov);
                            return;
                          }

                          if (!onOpenConstraintEditor) return;

                          const selectedUids = selected.includes(ov.uid)
                            ? selected
                            : [ov.uid];

                          const overlaysInPage = overlays.filter(
                            o =>
                              o.pageId === currentPageId &&
                              selectedUids.includes(o.uid)
                          );

                          const pg = pages.find(p => p.pageId === ov.pageId);

                          onOpenConstraintEditor({
                            constraintPageNo: pg?.constraintPageNo ?? 1,
                            overlays:
                              overlaysInPage.length > 0 ? overlaysInPage : [ov],
                            rightClickedUid: ov.uid,
                          });
                        }}
                      >
                        {renderOverlayContent(ov)}

                        {(r.w < 24 || r.h < 24) && (
                          <div
                            title="우클릭: 속성 / Rule 편집"
                            style={{
                              position: 'absolute',
                              left: '50%',
                              top: '50%',
                              width: 24,
                              height: 24,
                              transform: 'translate(-50%, -50%)',
                              background: 'rgba(0,0,0,0)',
                              pointerEvents: 'auto',
                              zIndex: 10,
                            }}
                          />
                        )}
                      </div>
                    </Rnd>
                  );
                })}

            {/* 마퀴 영역 */}
            {isOverlayVisible && isMarquee && (
              <div
                style={{
                  position: 'absolute',
                  left: marquee.x,
                  top: marquee.y,
                  width: marquee.w,
                  height: marquee.h,
                  border: '1px dashed #1e90ff',
                  background: 'rgba(30,144,255,0.12)',
                  pointerEvents: 'none',
                }}
              />
            )}
          </div>

          {/* 페이지 표시 */}
          <div
            style={{
              position: 'absolute',
              right: 12,
              bottom: 8,
              fontSize: 11,
              padding: '2px 8px',
              borderRadius: 999,
              background: 'rgba(15,23,42,0.75)',
              color: '#e5e7eb',
            }}
          >
            {pages.find(p => p.pageId === currentPageId)?.pageLabel ??
              pages.find(p => p.pageId === currentPageId)?.logicalPageIndex}
            / {getTotalPagesInternal() || '?'}
          </div>
        </div>
      ) : docId ? null : (
        <div className="mt-40 text-sm text-slate-400">
          상단의 <b>PDF 불러오기</b> 버튼으로 파일을 선택해 주세요.
        </div>
      )}
    </div>
  );
});

EditorWorkspace.displayName = 'EditorWorkspace';
