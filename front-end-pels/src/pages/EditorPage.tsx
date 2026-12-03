// src/pages/EditorPage.tsx
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useEffect,
} from 'react';
import type { ConstraintComponentRule } from '../types/constraints';
import { BaseLayout } from '../components/layout/BaseLayout';
import { EditorHeader } from '../components/editor/EditorHeader';
import type { ToolCategory } from '../components/editor/EditorHeader';
import { EditorFooter } from '../components/editor/EditorFooter';
import { ToolPalette } from '../components/editor/ToolPalette';
import {
  EditorWorkspace,
  type EditorWorkspaceHandle,
} from '../components/editor/EditorWorkspace';
// import type { OverlayType } from '../components/workspace/PDFWorkspace';
import type { OverlayType } from '../components/editor/EditorWorkspace';
import { useEditorStore } from '../stores/editorStore';
import { PDF_BOUNDARY } from '../lib/boundaryUtils';
import '../styles/editor.css';
import { useConstraintStore } from '../stores/constraintStore';
import { saveAs } from 'file-saver';
import { usePdfWheelScroll } from '../hooks/usePdfWheelScroll';
import { ConstraintEditorPanel } from '../components/editor/ConstraintEditorPanel';
import { ConstraintRuleListPanel } from '../components/editor/ConstraintRuleListPanel';
import { TreeListEditorPanel } from '../components/editor/TreeListEditorPanel';
// import { useSearchParams } from 'react-router-dom';
import axios from 'axios';
import { devLog, devWarn } from '../utils/devConsole';
import {
  decodeRuleComponent,
  decodeRuleExpressions,
  decodeRulePage,
} from '../utils/ruleHtmlDecode';

// V1 과 동일한 A4 비율 기준
const DESIGN_RATIO = PDF_BOUNDARY.height / PDF_BOUNDARY.width; // 736/520
const BASE_W = 720;
const BASE_H = Math.round(BASE_W * DESIGN_RATIO);

// 🔹 constraint JSON 포매터
//   - 기본 pretty-print(JSON.stringify(obj, null, 2))
//   - 그 뒤에 { "id": "XXXX" } 구조만 한 줄로 압축
function formatConstraintJson(obj: any): string {
  let s = JSON.stringify(obj, null, 2);

  // 1) 가장 단순한 { "id": "XXX" } 블럭 한 줄로
  //    줄 앞뒤 공백/탭, 중간 공백 다 허용
  s = s.replace(
    /\{\s*[\r\n]+\s*"id"\s*:\s*"([^"]+)"\s*[\r\n]+\s*\}/g,
    '{ "id": "$1" }'
  );

  return s;
}

function hasRuleData(ruleJson: any) {
  const hasPageRule =
    Array.isArray(ruleJson?.pages) &&
    ruleJson.pages.some((p: any) => {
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
    Array.isArray(ruleJson?.treelist) && ruleJson.treelist.length > 0;

  return hasPageRule || hasTreeList;
}

function moveRulesWithComponents(constraintDoc: any, moves: any[]) {
  if (!constraintDoc || !Array.isArray(constraintDoc.pages) || !moves.length) {
    return constraintDoc;
  }

  const getDialogControlIds = (dialog: any): string[] => {
    const ids = new Set<string>();
    const addControls = (controls: any) => {
      if (!Array.isArray(controls)) return;
      controls.forEach(control => {
        if (control?.id != null) ids.add(String(control.id));
      });
    };
    const addColumns = (columns: any) => {
      if (!Array.isArray(columns)) return;
      columns.forEach(column => addControls(column?.controls));
    };

    addControls(dialog?.controls);
    addColumns(dialog?.columns);
    (dialog?.tabs ?? []).forEach((tab: any) => {
      addControls(tab?.controls);
      addColumns(tab?.columns);
    });

    return [...ids];
  };

  const pages = constraintDoc.pages.map((page: any) => ({
    ...page,
    components: [...(page.components ?? [])],
    dialog: page.dialog ? [...page.dialog] : page.dialog,
    qr_dialog: page.qr_dialog ? [...page.qr_dialog] : page.qr_dialog,
    movetopage: page.movetopage ? [...page.movetopage] : page.movetopage,
    formdrawing: page.formdrawing ? [...page.formdrawing] : page.formdrawing,
  }));

  const grouped = new Map<string, any[]>();
  moves
    .filter(move => move.type !== 'movetopage' && move.type !== 'formdrawing')
    .forEach(move => {
      if (move.fromConstraintPageNo === move.toConstraintPageNo) return;
      const key = `${move.fromConstraintPageNo}:${move.toConstraintPageNo}`;
      grouped.set(key, [...(grouped.get(key) ?? []), move]);
    });

  grouped.forEach(group => {
    const { fromConstraintPageNo, toConstraintPageNo } = group[0];
    const movedIds = new Set(group.map(move => String(move.id)));
    const sourceIndex = pages.findIndex(
      (page: any) =>
        Number(page.constraintPageNo) === Number(fromConstraintPageNo)
    );
    if (sourceIndex < 0) return;

    let targetIndex = pages.findIndex(
      (page: any) =>
        Number(page.constraintPageNo) === Number(toConstraintPageNo)
    );
    if (targetIndex < 0) {
      pages.push({ constraintPageNo: toConstraintPageNo, components: [] });
      targetIndex = pages.length - 1;
    }

    const source = pages[sourceIndex];
    const target = pages[targetIndex];
    const movingRules = (source.components ?? []).filter((rule: any) =>
      movedIds.has(String(rule.id))
    );

    source.components = (source.components ?? []).filter(
      (rule: any) => !movedIds.has(String(rule.id))
    );
    target.components = [
      ...(target.components ?? []).filter(
        (rule: any) => !movedIds.has(String(rule.id))
      ),
      ...movingRules,
    ];

    const moveDialogs = (field: 'dialog' | 'qr_dialog') => {
      const list = Array.isArray(source[field]) ? source[field] : [];
      const moving = list.filter((dialog: any) => {
        const controlIds = getDialogControlIds(dialog);
        return (
          controlIds.length > 0 &&
          controlIds.some((id: string) => movedIds.has(id))
        );
      });

      if (moving.length === 0) return;
      source[field] = list.filter((dialog: any) => !moving.includes(dialog));
      target[field] = [...(target[field] ?? []), ...moving];
    };

    moveDialogs('dialog');
    moveDialogs('qr_dialog');
  });

  // 페이지 이동/도면조회는 components 배열이 아니라 페이지 Rule의 별도
  // 배열에 저장된다. 저장된 Rule을 다시 불러온 뒤 이 영역을 옮길 때도
  // 화면 오버레이와 Rule의 소속 페이지를 함께 변경해야 한다.
  const ruleOnlyGrouped = new Map<string, any[]>();
  moves
    .filter(
      move => move.type === 'movetopage' || move.type === 'formdrawing'
    )
    .forEach(move => {
      const key = `${move.type}:${move.fromConstraintPageNo}:${move.toConstraintPageNo}`;
      ruleOnlyGrouped.set(key, [...(ruleOnlyGrouped.get(key) ?? []), move]);
    });

  ruleOnlyGrouped.forEach(group => {
    const { type, fromConstraintPageNo, toConstraintPageNo } = group[0];
    const field = type as 'movetopage' | 'formdrawing';
    const sourceIndex = pages.findIndex(
      (page: any) =>
        Number(page.constraintPageNo) === Number(fromConstraintPageNo)
    );
    if (sourceIndex < 0) return;

    let targetIndex = pages.findIndex(
      (page: any) =>
        Number(page.constraintPageNo) === Number(toConstraintPageNo)
    );
    if (targetIndex < 0) {
      pages.push({ constraintPageNo: toConstraintPageNo, components: [] });
      targetIndex = pages.length - 1;
    }

    // Rule에서 복원한 특수 컴포넌트 ID는 "타입_제약페이지_순번" 형식이다.
    // 새로 추가했지만 아직 저장하지 않은 항목은 Rule에 없으므로 다음 저장 때
    // EditorWorkspace가 현재 오버레이 위치를 기준으로 새로 생성한다.
    const movesByIndex = new Map<number, any>();
    const pattern = new RegExp(`^${field}_(\\d+)_(\\d+)$`);
    group.forEach(move => {
      const matched = pattern.exec(String(move.id));
      if (matched) movesByIndex.set(Number(matched[2]) - 1, move);
    });
    if (movesByIndex.size === 0) return;

    const source = pages[sourceIndex];
    const target = pages[targetIndex];
    const sourceAreas = Array.isArray(source[field]) ? source[field] : [];
    const updateArea = (area: any, move: any) => ({
      ...area,
      ...(Number.isFinite(move.x) ? { x: move.x } : {}),
      ...(Number.isFinite(move.y) ? { y: move.y } : {}),
      ...(Number.isFinite(move.width) ? { width: move.width } : {}),
      ...(Number.isFinite(move.height) ? { height: move.height } : {}),
    });

    // 같은 페이지에서 방향키로 이동한 경우에는 Rule 배열 순서는 유지하고
    // 좌표만 갱신한다.
    if (sourceIndex === targetIndex) {
      source[field] = sourceAreas.map((area: any, index: number) => {
        const move = movesByIndex.get(index);
        return move ? updateArea(area, move) : area;
      });
      return;
    }

    const movingAreas = sourceAreas
      .map((area: any, index: number) => ({
        area,
        move: movesByIndex.get(index),
      }))
      .filter(item => item.move)
      .map(item => updateArea(item.area, item.move));
    if (movingAreas.length === 0) return;

    source[field] = sourceAreas.filter(
      (_: any, index: number) => !movesByIndex.has(index)
    );
    target[field] = [...(target[field] ?? []), ...movingAreas];
  });

  return { ...constraintDoc, pages };
}

function syncRuleOnlyOverlays(constraintDoc: any, items: any[]) {
  if (!constraintDoc || !Array.isArray(constraintDoc.pages)) {
    return constraintDoc;
  }

  const pages = constraintDoc.pages.map((page: any) => {
    const { movetopage, formdrawing, ...rest } = page;
    return { ...rest };
  });

  items.forEach(item => {
    const field = item.type as 'movetopage' | 'formdrawing';
    if (field !== 'movetopage' && field !== 'formdrawing') return;

    let page = pages.find(
      (candidate: any) =>
        Number(candidate.constraintPageNo) === Number(item.constraintPageNo)
    );
    if (!page) {
      page = { constraintPageNo: item.constraintPageNo, components: [] };
      pages.push(page);
    }

    const area = {
      x: item.x,
      y: item.y,
      width: item.width,
      height: item.height,
      ...(field === 'movetopage'
        ? { targetPdfPage: Number(item.value || 1) }
        : { value: String(item.value ?? '') }),
    };
    page[field] = [...(page[field] ?? []), area];
  });

  return { ...constraintDoc, pages };
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasDeletedIdReferenceInText(text: unknown, deletedIds: string[]) {
  if (typeof text !== 'string' || !text) return false;

  return deletedIds.some(id => {
    const escaped = escapeRegExp(String(id));

    return (
      // 모바일/공통 방식: W2345A0012003.value
      new RegExp(`\\b${escaped}\\.value\\b`).test(text) ||
      // 기존 웹 방식: _W2345A0012003_value
      new RegExp(`_${escaped}_value`).test(text)
    );
  });
}

function findRulesReferencingDeletedIds(
  constraintDoc: any,
  deletedIds: string[]
) {
  if (!constraintDoc?.pages || deletedIds.length === 0) return [];

  const result: Array<{
    constraintPageNo: number;
    ruleId: string;
  }> = [];

  for (const page of constraintDoc.pages ?? []) {
    for (const rule of page.components ?? []) {
      const hasReference =
        (rule.calculations ?? []).some(
          (calc: any) =>
            hasDeletedIdReferenceInText(calc.expression, deletedIds) ||
            hasDeletedIdReferenceInText(calc.when, deletedIds)
        ) ||
        (rule.constraints ?? []).some((c: any) =>
          hasDeletedIdReferenceInText(c.expression, deletedIds)
        ) ||
        (rule.events ?? []).some(
          (ev: any) =>
            hasDeletedIdReferenceInText(ev.condition, deletedIds) ||
            hasDeletedIdReferenceInText(ev.when, deletedIds)
        );

      if (hasReference) {
        result.push({
          constraintPageNo: Number(page.constraintPageNo),
          ruleId: String(rule.id),
        });
      }
    }
  }

  return result;
}

function cleanupConstraintRulesByDeletedIds(
  constraintDoc: any,
  deletedIds: string[],
  options?: {
    removeExpressionReferenceRules?: boolean;
    clearAll?: boolean;
    clearPage?: boolean;
    constraintPageNo?: number;
  }
) {
  if (!constraintDoc?.pages) return constraintDoc;

  if (options?.clearAll) {
    return {
      ...constraintDoc,
      treelist: [],
      pages: [],
    };
  }

  const ids = Array.from(new Set(deletedIds.filter(Boolean).map(String)));
  const deletedSet = new Set(ids);

  // movetopage/formdrawing은 components와 별도 배열로 저장된다.
  // Rule을 다시 불러온 뒤에는 복원용 ID가 "타입_제약페이지_순번" 형식이므로,
  // 해당 순번을 함께 제거해야 복원 effect가 삭제한 영역을 되살리지 않는다.
  const getDeletedRuleOnlyIndexes = (type: 'movetopage' | 'formdrawing') => {
    const indexesByPage = new Map<number, Set<number>>();
    const pattern = new RegExp(`^${type}_(\\d+)_(\\d+)$`);

    ids.forEach(id => {
      const match = pattern.exec(id);
      if (!match) return;

      const constraintPageNo = Number(match[1]);
      const index = Number(match[2]);
      if (!Number.isFinite(constraintPageNo) || !Number.isFinite(index)) return;

      const indexes = indexesByPage.get(constraintPageNo) ?? new Set<number>();
      indexes.add(index);
      indexesByPage.set(constraintPageNo, indexes);
    });

    return indexesByPage;
  };

  const deletedMoveToPageIndexes = getDeletedRuleOnlyIndexes('movetopage');
  const deletedFormDrawingIndexes = getDeletedRuleOnlyIndexes('formdrawing');

  const cleanupTreeItems = (items: any[] | undefined): any[] | undefined => {
    if (!Array.isArray(items)) return items;

    return items
      .filter(item => !deletedSet.has(String(item.id)))
      .map(item => ({
        ...item,
        children: cleanupTreeItems(item.children),
      }));
  };

  const cleanupControls = (controls: any[] | undefined): any[] | undefined => {
    if (!Array.isArray(controls)) return controls;

    return controls.filter(ctrl => !deletedSet.has(String(ctrl.id)));
  };

  const cleanupDialog = (dialog: any[] | undefined): any[] | undefined => {
    if (!Array.isArray(dialog)) return dialog;

    return dialog
      .map(dialog => ({
        ...dialog,
        controls: cleanupControls(dialog.controls),
        columns: Array.isArray(dialog.columns)
          ? dialog.columns
              .map((col: any) => ({
                ...col,
                controls: cleanupControls(col.controls),
              }))
              .filter((col: any) => {
                return !Array.isArray(col.controls) || col.controls.length > 0;
              })
          : dialog.columns,
        tabs: Array.isArray(dialog.tabs)
          ? dialog.tabs
              .map((tab: any) => ({
                ...tab,
                controls: cleanupControls(tab.controls),
                columns: Array.isArray(tab.columns)
                  ? tab.columns
                      .map((col: any) => ({
                        ...col,
                        controls: cleanupControls(col.controls),
                      }))
                      .filter((col: any) => {
                        return (
                          !Array.isArray(col.controls) ||
                          col.controls.length > 0
                        );
                      })
                  : tab.columns,
              }))
              .filter((tab: any) => {
                const hasControls =
                  Array.isArray(tab.controls) && tab.controls.length > 0;
                const hasColumns =
                  Array.isArray(tab.columns) && tab.columns.length > 0;

                return hasControls || hasColumns;
              })
          : dialog.tabs,
      }))
      .filter(dialog => {
        const hasControls =
          Array.isArray(dialog.controls) && dialog.controls.length > 0;
        const hasColumns =
          Array.isArray(dialog.columns) && dialog.columns.length > 0;
        const hasTabs = Array.isArray(dialog.tabs) && dialog.tabs.length > 0;

        return hasControls || hasColumns || hasTabs;
      });
  };

  const cleanupSections = (sections: any[] | undefined): any[] | undefined => {
    if (!Array.isArray(sections)) return sections;

    return sections
      .map(section => ({
        ...section,
        controls: cleanupControls(section.controls),
      }))
      .filter(section => {
        return !Array.isArray(section.controls) || section.controls.length > 0;
      });
  };

  const isTargetClearPage = (page: any) => {
    if (!options?.clearPage) return false;
    if (options.constraintPageNo === undefined) return false;

    return Number(page.constraintPageNo) === Number(options.constraintPageNo);
  };

  const nextPages = (constraintDoc.pages ?? [])
    .map((page: any) => {
      // 현재 페이지 초기화면 해당 page rule 자체 제거
      // components 외 dialog, qr_dialog, sections, movetopage까지 같이 제거
      if (isTargetClearPage(page)) {
        return null;
      }

      const nextPage = {
        ...page,
        components: (page.components ?? [])
          .filter((rule: any) => {
            const ruleId = String(rule.id);

            // 삭제된 component 자체 rule은 항상 삭제
            if (deletedSet.has(ruleId)) return false;

            const hasExpressionReference =
              (rule.calculations ?? []).some(
                (calc: any) =>
                  hasDeletedIdReferenceInText(calc.expression, ids) ||
                  hasDeletedIdReferenceInText(calc.when, ids)
              ) ||
              (rule.constraints ?? []).some((c: any) =>
                hasDeletedIdReferenceInText(c.expression, ids)
              ) ||
              (rule.events ?? []).some(
                (ev: any) =>
                  hasDeletedIdReferenceInText(ev.condition, ids) ||
                  hasDeletedIdReferenceInText(ev.when, ids)
              );

            if (
              hasExpressionReference &&
              options?.removeExpressionReferenceRules
            ) {
              return false;
            }

            return true;
          })
          .map((rule: any) => ({
            ...rule,

            groupby: Array.isArray(rule.groupby)
              ? rule.groupby.filter((g: any) => !deletedSet.has(String(g.id)))
              : rule.groupby,

            calculations: Array.isArray(rule.calculations)
              ? rule.calculations.filter(
                  (calc: any) => !deletedSet.has(String(calc.targetId))
                )
              : rule.calculations,

            events: Array.isArray(rule.events)
              ? rule.events.filter(
                  (ev: any) => !deletedSet.has(String(ev.targetId))
                )
              : rule.events,

            styles: Array.isArray(rule.styles)
              ? rule.styles
                  .map((style: any) => {
                    if (
                      style.targetId &&
                      deletedSet.has(String(style.targetId))
                    ) {
                      return null;
                    }

                    if (Array.isArray(style.targetIds)) {
                      const nextTargetIds = style.targetIds.filter(
                        (id: string) => !deletedSet.has(String(id))
                      );

                      if (nextTargetIds.length === 0) return null;

                      return {
                        ...style,
                        targetIds: nextTargetIds,
                      };
                    }

                    return style;
                  })
                  .filter(Boolean)
              : rule.styles,

            children: cleanupTreeItems(rule.children),
          }))
          .filter((rule: any) => {
            const hasSomething =
              rule.calculations?.length ||
              rule.constraints?.length ||
              rule.events?.length ||
              rule.styles?.length ||
              rule.groupby?.length ||
              rule.groupType ||
              rule.children?.length;

            return hasSomething;
          }),

        dialog: cleanupDialog(page.dialog),
        qr_dialog: cleanupDialog(page.qr_dialog),
        sections: cleanupSections(page.sections),
        movetopage: Array.isArray(page.movetopage)
          ? page.movetopage.filter(
              (_: any, index: number) =>
                !deletedMoveToPageIndexes
                  .get(Number(page.constraintPageNo))
                  ?.has(index + 1)
            )
          : page.movetopage,
        formdrawing: Array.isArray(page.formdrawing)
          ? page.formdrawing.filter(
              (_: any, index: number) =>
                !deletedFormDrawingIndexes
                  .get(Number(page.constraintPageNo))
                  ?.has(index + 1)
            )
          : page.formdrawing,
      };

      return nextPage;
    })
    .filter(Boolean)
    .filter((page: any) => {
      const hasComponents =
        Array.isArray(page.components) && page.components.length > 0;

      const hasDialog =
        Array.isArray(page.dialog) && page.dialog.length > 0;

      const hasQrDialog =
        Array.isArray(page.qr_dialog) && page.qr_dialog.length > 0;

      const hasSections =
        Array.isArray(page.sections) && page.sections.length > 0;

      const hasMoveToPage =
        Array.isArray(page.movetopage) && page.movetopage.length > 0;

      const hasFormDrawing =
        Array.isArray(page.formdrawing) && page.formdrawing.length > 0;

      return (
        hasComponents ||
        hasDialog ||
        hasQrDialog ||
        hasSections ||
        hasMoveToPage ||
        hasFormDrawing
      );
    });

  return {
    ...constraintDoc,
    treelist: cleanupTreeItems(constraintDoc.treelist) ?? [],
    pages: nextPages,
  };
}

export function EditorPage() {
  const {
    selectedCategory,
    // selectedTool,
    isOverlayVisible,
    currentFile,
    isModified,
    wordCount,
    pageCount,
    isPersistEnabled,
    setSelectedCategory,
    setSelectedTool,
    setIsOverlayVisible,
    setCurrentPage,
    togglePersist,
  } = useEditorStore();

  // constraint.json 편집용 상태
  // const { constraintDoc, setConstraintDoc, ensureComponentRule } =
  const { constraintDoc, setConstraintDoc } = useConstraintStore();

  const handleCopyPageResult = ({
    fromConstraintPageNo,
    toConstraintPageNo,
    idMap,
  }: {
    fromConstraintPageNo: number;
    toConstraintPageNo: number;
    idMap: Record<string, string>;
  }) => {
    setConstraintDoc(prev => {
      if (!prev?.pages?.length) return prev;

      const pages = [...prev.pages];

      const srcPageRule = pages.find(
        p => Number(p.constraintPageNo) === Number(fromConstraintPageNo)
      );
      if (!srcPageRule) return prev;

      const copiedPageRule = {
        ...srcPageRule,
        constraintPageNo: toConstraintPageNo,
        components: Array.isArray(srcPageRule.components)
          ? srcPageRule.components.map(rule => remapComponentRule(rule, idMap))
          : [],
        dialog: remapDialog(srcPageRule.dialog, idMap),
        qr_dialog: remapDialog(srcPageRule.qr_dialog, idMap),
      };

      const idx = pages.findIndex(
        p => Number(p.constraintPageNo) === Number(toConstraintPageNo)
      );

      if (idx === -1) {
        pages.push(copiedPageRule);
      } else {
        pages[idx] = copiedPageRule;
      }

      return { ...prev, pages };
    });
  };

  const handleDeletePageResult = ({
    deletedConstraintPageNo,
  }: {
    deletedConstraintPageNo: number;
  }) => {
    setConstraintDoc(prev => ({
      ...prev,
      pages: prev.pages.filter(
        p => p.constraintPageNo !== deletedConstraintPageNo
      ),
    }));
  };

  const remapTreeItems = (
    items: any[] | undefined,
    idMap: Record<string, string>
  ): any[] | undefined =>
    Array.isArray(items)
      ? items.map(item => ({
          ...item,
          id: idMap[item.id] ?? item.id,
          children: remapTreeItems(item.children, idMap),
        }))
      : undefined;

  const remapControls = (
    controls: any[] | undefined,
    idMap: Record<string, string>
  ): any[] | undefined =>
    Array.isArray(controls)
      ? controls.map(ctrl => ({
          ...ctrl,
          id: idMap[ctrl.id] ?? ctrl.id,
        }))
      : undefined;

  const remapDialog = (
    dialog: any[] | undefined,
    idMap: Record<string, string>
  ): any[] | undefined =>
    Array.isArray(dialog)
      ? dialog.map(dialog => ({
          ...dialog,
          columns: Array.isArray(dialog.columns)
            ? dialog.columns.map((col: any) => ({
                ...col,
                controls: remapControls(col.controls, idMap),
              }))
            : dialog.columns,
        }))
      : undefined;

  const remapComponentRule = (rule: any, idMap: Record<string, string>) => {
    const ids = Object.keys(idMap).sort((a, b) => b.length - a.length);
    const replaceId = (text: string) => {
      if (Object.prototype.hasOwnProperty.call(idMap, text)) return idMap[text];
      return ids.reduce((result, id) => result.replace(
        new RegExp(`(^|[^A-Za-z0-9])(${escapeRegExp(id)})(?=$|[^A-Za-z0-9])`, 'g'),
        (_match, prefix: string) => `${prefix}${idMap[id]}`
      ), text);
    };
    const visit = (value: any): any => {
      if (typeof value === 'string') return replaceId(value);
      if (Array.isArray(value)) return value.map(visit);
      if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
      return value;
    };
    return visit(rule);
  };

  // 현재 constraint 편집 대상 (페이지, 컴포넌트 id)
  const [constraintSelection, setConstraintSelection] = useState<{
    page: number; // 표시용 logical page
    constraintPageNo: number; // 실제 rule 매칭용
    primaryId: string;
    ids: string[];
    mode: 'rule' | 'page';
  } | null>(null);

  // const [rightClickedOverlayUid, setRightClickedOverlayUid] = useState<
  //   string | null
  // >(null);

  type RightClickedOverlayMeta = {
    uid: string;
    id: string;
    type: OverlayType;
    option?: string;
    id_key?: string;
    checked_value?: string;
    checked_value_source_id?: string;
    title?: string;
  };

  const [rightClickedOverlays, setRightClickedOverlays] = useState<
    RightClickedOverlayMeta[]
  >([]);

  const hasRightClickedCheckbox = rightClickedOverlays.some(
    item => item.type === 'checkbox'
  );

  const [idKeyDraftByUid, setIdKeyDraftByUid] = useState<
    Record<string, string>
  >({});

  const [idKeyFindText, setIdKeyFindText] = useState('');
  const [idKeyReplaceText, setIdKeyReplaceText] = useState('');

  const [autoGeneratedIdKeyByUid, setAutoGeneratedIdKeyByUid] = useState<
    Record<string, boolean>
  >({});

  const [checkedValueDraftByUid, setCheckedValueDraftByUid] = useState<
    Record<string, string>
  >({});

  const [checkedValueSourceIdDraftByUid, setCheckedValueSourceIdDraftByUid] =
    useState<Record<string, string>>({});

  const [titleDraftByUid, setTitleDraftByUid] = useState<
    Record<string, string>
  >({});

  const [activeIdKeyOverlayUid, setActiveIdKeyOverlayUid] = useState<
    string | null
  >(null);

  const [showCheckboxValueFields, setShowCheckboxValueFields] = useState(false);

  // 편집 텍스트 (JSON 형태)
  const [constraintEditorText, setConstraintEditorText] = useState('');
  const [constraintHelperText, setConstraintHelperText] = useState('');

  const [ruleExternalInsertText, setRuleExternalInsertText] = useState<{
    value: string;
    seq: number;
  } | null>(null);

  const wsRef = useRef<EditorWorkspaceHandle | null>(null);
  // DB 수신 시 PDF 로드가 끝난 뒤에만 오버레이를 복원한다.
  // 고정 시간 지연으로 복원하면 PDF가 페이지 상태를 만드는 중 JSON이 다시 pages를 교체할 수 있다.
  const [pendingOverlayJson, setPendingOverlayJson] = useState<string | null>(
    null
  );
  const isRestoringPendingOverlayRef = useRef(false);

  // Header / Footer / Center 높이 측정용
  const headerRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const centerRef = useRef<HTMLDivElement | null>(null);
  const pdfScrollRef = useRef<HTMLDivElement | null>(null);
  usePdfWheelScroll(pdfScrollRef, direction => {
    if (direction > 0) wsRef.current?.goNextPage();
    else wsRef.current?.goPrevPage();
  });

  // 줌 레벨(%) & 실제 페이지 스케일
  const [zoomLevel, setZoomLevel] = useState(100);
  const [pageScale, setPageScale] = useState(1);

  // Workspace 가 알려주는 현재 페이지/총 페이지
  const [pageInfo, setPageInfo] = useState<{ current: number; total: number }>({
    current: 1,
    total: 0,
  });

  const currentPageItem = wsRef.current
    ?.exportFullState()
    .pages.find(p => p.logicalPageIndex === pageInfo.current);

  const currentConstraintPageNo =
    currentPageItem?.constraintPageNo ?? pageInfo.current;

  // ===== undo / redo snapshot =====
  interface EditorSnapshot {
    workspaceState: any;
    constraintDoc: any;
  }

  const undoStack = useRef<EditorSnapshot[]>([]);
  const redoStack = useRef<EditorSnapshot[]>([]);
  const MAX_HISTORY = 10;

  const pushSnapshot = useCallback(() => {
    if (!wsRef.current) return;

    undoStack.current.push({
      workspaceState: wsRef.current.exportFullState(),
      constraintDoc: JSON.parse(JSON.stringify(constraintDoc)),
    });

    if (undoStack.current.length > MAX_HISTORY) {
      undoStack.current.shift();
    }

    redoStack.current = [];
  }, [constraintDoc]);

  const handleUndo = useCallback(() => {
    if (!undoStack.current.length || !wsRef.current) return;

    const currentState = wsRef.current.exportFullState();

    const snapshot = undoStack.current.pop()!;

    redoStack.current.push({
      workspaceState: currentState,
      constraintDoc: JSON.parse(JSON.stringify(constraintDoc)),
    });

    wsRef.current.restoreFullState(snapshot.workspaceState);
    setConstraintDoc(snapshot.constraintDoc);
  }, [constraintDoc]);

  const handleRedo = useCallback(() => {
    if (!redoStack.current.length || !wsRef.current) return;

    const currentState = wsRef.current.exportFullState();

    const snapshot = redoStack.current.pop()!;

    undoStack.current.push({
      workspaceState: currentState,
      constraintDoc: JSON.parse(JSON.stringify(constraintDoc)),
    });

    wsRef.current.restoreFullState(snapshot.workspaceState);
    setConstraintDoc(snapshot.constraintDoc);
  }, [constraintDoc]);

  const handleCopyPageResults = (
    results: {
      fromConstraintPageNo: number;
      toConstraintPageNo: number;
      idMap: Record<string, string>;
    }[]
  ) => {
    setConstraintDoc(prev => {
      if (!prev?.pages?.length) return prev;

      const pages = [...prev.pages];

      results.forEach(({ fromConstraintPageNo, toConstraintPageNo, idMap }) => {
        const srcPageRule = pages.find(
          p => Number(p.constraintPageNo) === Number(fromConstraintPageNo)
        );
        if (!srcPageRule) return;

        const copiedPageRule = {
          ...srcPageRule,
          constraintPageNo: toConstraintPageNo,
          components: Array.isArray(srcPageRule.components)
            ? srcPageRule.components.map(rule =>
                remapComponentRule(rule, idMap)
              )
            : [],
          dialog: remapDialog(srcPageRule.dialog, idMap),
          qr_dialog: remapDialog(srcPageRule.qr_dialog, idMap),
        };

        const idx = pages.findIndex(
          p => Number(p.constraintPageNo) === Number(toConstraintPageNo)
        );

        if (idx === -1) {
          pages.push(copiedPageRule);
        } else {
          pages[idx] = copiedPageRule;
        }
      });

      return { ...prev, pages };
    });
  };

  // PDF 로드 완료 상태 (총 페이지가 0보다 크면 PDF가 로드된 것으로 간주)
  const hasPdfLoaded = pageInfo.total > 0;
  const [docKey, setDocKey] = useState<string>('DOC0001');
  const [isRuleListOpen, setIsRuleListOpen] = useState(false);

  const [isTreeEditorOpen, setIsTreeEditorOpen] = useState(false);
  const [treeEditorMode, setTreeEditorMode] = useState<'create' | 'edit'>(
    'create'
  );

  // const [searchParams] = useSearchParams();
  // const docId = searchParams.get('docId') ?? undefined;

  const buildDocKeyFromApi = (PRCDOC_CFY?: string, PRCDOC_NO?: string) => {
    const cfy = String(PRCDOC_CFY ?? '').trim();
    const noRaw = String(PRCDOC_NO ?? '').trim();
    const no = noRaw.includes('-') ? (noRaw.split('-').pop() ?? '') : noRaw;

    return `${cfy}${no}`.replace(/[^A-Za-z0-9]/g, '');
  };

  const params = new URLSearchParams(window.location.search);
  const FRM_UNQ_KY_VAL = params.get('FRM_UNQ_KY_VAL');
  const sourceMode: 'db' | 'local' = FRM_UNQ_KY_VAL ? 'db' : 'local';

  useEffect(() => {
    if (!FRM_UNQ_KY_VAL) return;
    if (pageInfo.total > 0) return;

    const load = async () => {
      const metaRes = await axios.get('/mpps/api/Form_Json_M', {
        params: { FRM_UNQ_KY_VAL },
        withCredentials: true,
      });

      devLog('[EditorPage] API response:', metaRes.data);
      devLog('[EditorPage] PRCDOC_CFY:', metaRes.data?.PRCDOC_CFY);
      devLog('[EditorPage] PRCDOC_NO:', metaRes.data?.PRCDOC_NO);

      const { PDF_PATH, FRM_OVER_JSON, FRM_CONS_JSON, PRCDOC_CFY, PRCDOC_NO } =
        metaRes.data;

      const nextDocKey = buildDocKeyFromApi(PRCDOC_CFY, PRCDOC_NO);

      devLog('[EditorPage] buildDocKeyFromApi input', {
        PRCDOC_CFY,
        PRCDOC_NO,
      });
      devLog('[EditorPage] generated docKey:', nextDocKey);

      if (sourceMode === 'db') {
        setDocKey(buildDocKeyFromApi(PRCDOC_CFY, PRCDOC_NO));
      }

      function shouldUseFileProxy(filePath: string) {
        try {
          const fileOrigin = new URL(filePath).origin;
          return fileOrigin !== window.location.origin;
        } catch {
          return true;
        }
      }

      if (!PDF_PATH) return;

      // PDF origin이 다르면 프록시 사용
      if (shouldUseFileProxy(PDF_PATH)) {
        const pdfRes = await axios.get('/mpps/proxy/file', {
          params: { path: PDF_PATH },
          responseType: 'blob',
          withCredentials: true,
        });

        const file = new File([pdfRes.data], 'form.pdf', {
          type: 'application/pdf',
        });

        wsRef.current?.loadPdfFile(file);
      } else {
        await wsRef.current?.loadPdfFromUrl?.(PDF_PATH);
      }

      // Constraint
      if (FRM_CONS_JSON) {
        const parsedConsDoc = JSON.parse(FRM_CONS_JSON);
        setConstraintDoc(decodeRuleExpressions(parsedConsDoc));
      }

      // Overlay는 PDF 페이지가 준비된 뒤 별도 effect에서 복원한다.
      if (FRM_OVER_JSON) {
        setPendingOverlayJson(FRM_OVER_JSON);
      }
    };

    load().catch(err => {
      console.error('[Editor][DB] load failed', err);
    });
  }, [FRM_UNQ_KY_VAL, pageInfo.total, sourceMode, setConstraintDoc]);

  useEffect(() => {
    if (
      !pendingOverlayJson ||
      pageInfo.total <= 0 ||
      isRestoringPendingOverlayRef.current ||
      !wsRef.current
    ) {
      return;
    }

    isRestoringPendingOverlayRef.current = true;
    const overlayFile = new File([pendingOverlayJson], 'overlay.json', {
      type: 'application/json',
    });

    void wsRef.current.restoreFromJson(overlayFile).finally(() => {
      isRestoringPendingOverlayRef.current = false;
      setPendingOverlayJson(null);
    });
  }, [pendingOverlayJson, pageInfo.total]);

  // ===== 스케일 계산 (V1 방식 + 줌 반영) =====
  const recalcScale = useCallback(() => {
    const headerH = headerRef.current?.offsetHeight ?? 0;
    const footerH = footerRef.current?.offsetHeight ?? 0;
    const centerW = centerRef.current?.offsetWidth ?? window.innerWidth;

    const verticalPadding = 24; // 위아래 여유 (py-3 * 2 = 24)
    const horizontalPadding = 32; // 좌우 여유

    const availableH = window.innerHeight - headerH - footerH - verticalPadding;
    const availableW = centerW - horizontalPadding;

    const sH = availableH / BASE_H;
    const sW = availableW / BASE_W;

    // 기본 스케일 (0.1배 ~ 1배)
    const base = Math.min(1, Math.max(0.1, Math.min(sH, sW)));
    const zoomFactor = zoomLevel / 100;

    setPageScale(base * zoomFactor);
  }, [zoomLevel]);

  useLayoutEffect(() => {
    recalcScale();

    const onResize = () => recalcScale();
    window.addEventListener('resize', onResize);

    const ro = new ResizeObserver(() => recalcScale());
    if (headerRef.current) ro.observe(headerRef.current);
    if (footerRef.current) ro.observe(footerRef.current);
    if (centerRef.current) ro.observe(centerRef.current);

    // 첫 프레임 한번 더
    requestAnimationFrame(() => recalcScale());

    return () => {
      window.removeEventListener('resize', onResize);
      ro.disconnect();
    };
  }, [recalcScale]);

  // ===== 줌 컨트롤 =====
  const handleZoomIn = useCallback(
    () => setZoomLevel(prev => Math.min(prev + 10, 200)),
    []
  );
  const handleZoomOut = useCallback(
    () => setZoomLevel(prev => Math.max(prev - 10, 25)),
    []
  );

  // ===== 카테고리 선택 =====
  const handleCategorySelect = useCallback(
    (category: ToolCategory | null) => {
      const totalPages = pageInfo.total;
      const currentPage = pageInfo.current;
      const isDisabled = totalPages === 0;

      if (isDisabled) {
        devLog('🚫 [EditorPage] Category 선택 차단 (총 페이지 0)', {
          category,
        });
        return;
      }
      if (category && !isOverlayVisible) {
        setIsOverlayVisible(true);
      }
      setSelectedCategory(category);
      devLog('📝 [EditorPage] Category 선택 변경', {
        previous: selectedCategory,
        next: category,
        currentPage,
        totalPages,
      });
    },
    [
      pageInfo,
      selectedCategory,
      isOverlayVisible,
      setSelectedCategory,
      setIsOverlayVisible,
    ]
  );

  // ===== constraint JSON 저장 =====
  const handleSaveConstraintJson = () => {
    const ruleJsonText = wsRef.current?.exportRuleJsonString?.();
    const ruleJson = ruleJsonText ? JSON.parse(ruleJsonText) : constraintDoc;

    if (!hasRuleData(ruleJson)) {
      alert('저장할 Rule 데이터가 없습니다.');
      return;
    }

    const defaultBase =
      (currentFile?.replace(/\.[^/.]+$/, '') || 'constraints') + '_rules';

    const input = window.prompt(
      '저장할 Rule JSON 파일명을 입력하세요 (확장자 없이 또는 .json 포함):',
      defaultBase
    );

    if (input === null) {
      return;
    }

    const safeBase = input.trim().replace(/[/\\?%*:|"<>]/g, '_');
    if (!safeBase) {
      alert('파일명이 올바르지 않습니다.');
      return;
    }

    const fileName = safeBase.toLowerCase().endsWith('.json')
      ? safeBase
      : `${safeBase}.json`;

    const blob = new Blob([formatConstraintJson(ruleJson)], {
      type: 'application/json',
    });

    saveAs(blob, fileName);
  };

  // ===== constraint JSON 불러오기 =====
  const handleLoadConstraintJson = (file: File) => {
    const reader = new FileReader();

    reader.onload = () => {
      try {
        const text = String(reader.result || '');
        const obj = decodeRuleExpressions(JSON.parse(text));

        if (!obj || !Array.isArray(obj.pages)) {
          alert(
            '올바른 constraint JSON 형식이 아닙니다.\n(pages 배열이 없습니다)'
          );
          return;
        }

        // 🔍 1) 템플릿 JSON처럼 생긴 경우 걸러내기
        const firstPage = obj.pages[0];
        const firstComp = firstPage?.components?.[0];

        const looksLikeTemplate =
          !!obj.doc || // 템플릿 JSON은 doc 정보가 있을 가능성 큼
          (firstComp && firstComp.type && typeof firstComp.x === 'number');

        if (looksLikeTemplate) {
          alert(
            '이 파일은 "템플릿 JSON"으로 보입니다.\n상단의 "JSON 불러오기" 버튼을 사용해 주세요.'
          );
          return;
        }

        // 🔍 2) 정말 constraint JSON 같이 생겼는지 한 번 더 체크
        const looksLikeConstraint =
          !!obj.docId ||
          obj.pages.some((p: any) => {
            const hasComponentRule = (p.components || []).some(
              (c: any) => c.constraints || c.events || c.groupby
            );

            const hasMoveToPage =
              Array.isArray(p.movetopage) && p.movetopage.length > 0;

            const hasFormDrawing =
              Array.isArray(p.formdrawing) && p.formdrawing.length > 0;

            const hasDialog =
              Array.isArray(p.dialog) && p.dialog.length > 0;

            const hasQrDialog =
              Array.isArray(p.qr_dialog) && p.qr_dialog.length > 0;

            const hasSections =
              Array.isArray(p.sections) && p.sections.length > 0;

            return (
              hasComponentRule ||
              hasMoveToPage ||
              hasFormDrawing ||
              hasDialog ||
              hasQrDialog ||
              hasSections
            );
          });

        if (!looksLikeConstraint) {
          alert(
            'constraint JSON 형식으로 보이지 않습니다.\n파일 내용을 다시 확인해 주세요.'
          );
          return;
        }

        if (!obj.docId) {
          obj.docId = 'W2345A';
        }

        setConstraintDoc(obj);
        alert('constraint JSON이 불러와졌습니다.');
      } catch (err) {
        console.error(err);
        alert('constraint JSON 파싱에 실패했습니다.');
      }
    };

    reader.readAsText(file, 'utf-8');
  };

  const handleToolSelect = useCallback(
    (tool: string) => {
      setSelectedTool(tool);
    },
    [setSelectedTool]
  );

  const handleToggleOverlay = useCallback(() => {
    setIsOverlayVisible(!isOverlayVisible);
  }, [isOverlayVisible, setIsOverlayVisible]);

  const handleTogglePersist = useCallback(() => {
    togglePersist();
  }, [togglePersist]);

  // Workspace → EditorPage 로 페이지 정보 전달
  const handlePageInfoChange = useCallback(
    ({
      currentPage,
      totalPages,
    }: {
      currentPage: number;
      totalPages: number;
    }) => {
      setPageInfo({
        current: currentPage,
        total: totalPages,
      });
      setCurrentPage(currentPage);
    },
    [setCurrentPage]
  );

  // ===== 정렬/간격/크기/초기화 → EditorWorkspaceHandle 연결 =====
  const handleAlignLeft = useCallback(() => {
    wsRef.current?.alignLeft();
  }, []);
  const handleAlignHCenter = useCallback(() => {
    wsRef.current?.alignHCenter();
  }, []);
  const handleAlignRight = useCallback(() => {
    wsRef.current?.alignRight();
  }, []);
  const handleAlignTop = useCallback(() => {
    wsRef.current?.alignTop();
  }, []);
  const handleAlignVCenter = useCallback(() => {
    wsRef.current?.alignVCenter();
  }, []);
  const handleAlignBottom = useCallback(() => {
    wsRef.current?.alignBottom();
  }, []);
  const handleDistributeHorizontally = useCallback(() => {
    wsRef.current?.distributeHorizontally();
  }, []);
  const handleDistributeVertically = useCallback(() => {
    wsRef.current?.distributeVertically();
  }, []);
  const handleResizePlus = useCallback(() => {
    wsRef.current?.resizeSelectedPlus();
  }, []);
  const handleResizeMinus = useCallback(() => {
    wsRef.current?.resizeSelectedMinus();
  }, []);
  const handleResizeWidthPlus = useCallback(() => {
    wsRef.current?.resizeSelectedWidthPlus();
  }, []);

  const handleResizeWidthMinus = useCallback(() => {
    wsRef.current?.resizeSelectedWidthMinus();
  }, []);

  const handleResizeHeightPlus = useCallback(() => {
    wsRef.current?.resizeSelectedHeightPlus();
  }, []);

  const handleResizeHeightMinus = useCallback(() => {
    wsRef.current?.resizeSelectedHeightMinus();
  }, []);
  const handleDeletedOverlayIds = useCallback(
    (
      deletedIds: string[],
      options?: {
        clearAll?: boolean;
        clearPage?: boolean;
        constraintPageNo?: number;
      }
    ) => {
      const ids = Array.from(new Set(deletedIds.filter(Boolean).map(String)));

      if (options?.clearAll) {
        setConstraintDoc(prev =>
          cleanupConstraintRulesByDeletedIds(prev, ids, {
            clearAll: true,
          })
        );

        setConstraintSelection(null);
        setConstraintEditorText('');
        setConstraintHelperText('');
        setRuleExternalInsertText(null);
        return;
      }

      if (options?.clearPage) {
        setConstraintDoc(prev =>
          cleanupConstraintRulesByDeletedIds(prev, ids, {
            clearPage: true,
            constraintPageNo: options.constraintPageNo,
          })
        );

        setConstraintSelection(prev => {
          if (!prev) return prev;

          if (
            options.constraintPageNo !== undefined &&
            Number(prev.constraintPageNo) === Number(options.constraintPageNo)
          ) {
            setConstraintEditorText('');
            setConstraintHelperText('');
            setRuleExternalInsertText(null);
            return null;
          }

          return prev;
        });

        return;
      }

      if (ids.length === 0) return;

      const referencingRules = findRulesReferencingDeletedIds(
        constraintDoc,
        ids
      ).filter(rule => {
        if (options?.constraintPageNo === undefined) return true;

        return (
          Number(rule.constraintPageNo) === Number(options.constraintPageNo)
        );
      });

      let removeExpressionReferenceRules = false;

      if (referencingRules.length > 0) {
        removeExpressionReferenceRules = window.confirm(
          [
            '삭제하려는 component ID가 Rule 수식에서 참조되고 있습니다.',
            '',
            `삭제 ID: ${ids.join(', ')}`,
            '',
            '참조 중인 Rule:',
            ...referencingRules.map(
              r => `- page ${r.constraintPageNo} / id ${r.ruleId}`
            ),
            '',
            '이 ID를 참조하는 Rule을 함께 삭제하시겠습니까?',
            '',
            '확인: 참조 Rule 삭제',
            '취소: 참조 Rule 유지',
          ].join('\n')
        );
      }

      setConstraintDoc(prev =>
        cleanupConstraintRulesByDeletedIds(prev, ids, {
          constraintPageNo: options?.constraintPageNo,
          removeExpressionReferenceRules,
        })
      );

      setConstraintSelection(prev => {
        if (!prev) return prev;

        if (ids.includes(String(prev.primaryId))) {
          setConstraintEditorText('');
          setConstraintHelperText('');
          setRuleExternalInsertText(null);
          return null;
        }

        return {
          ...prev,
          ids: prev.ids.filter(id => !ids.includes(String(id))),
        };
      });
    },
    [constraintDoc, setConstraintDoc]
  );
  const handleClearPage = useCallback(() => {
    // 현재 페이지의 컴포넌트와 Rule이 함께 삭제되므로 실행 전 확인한다.
    if (!window.confirm('현재 페이지의 모든 컴포넌트를 초기화하시겠습니까?')) {
      return;
    }

    wsRef.current?.clearPage();
  }, []);
  const handleClearAll = useCallback(() => {
    // 전체 페이지의 컴포넌트와 Rule이 함께 삭제되므로 실행 전 확인한다.
    if (!window.confirm('전체 페이지의 모든 컴포넌트를 초기화하시겠습니까?')) {
      return;
    }

    wsRef.current?.clearAll();
  }, []);
  const handleAutoDetectGlyphCheckboxes = useCallback(() => {
    if (
      !window.confirm(
        "현재 PDF의 '□' 문자를 찾아 체크박스를 자동 배치하시겠습니까?"
      )
    ) {
      return;
    }

    wsRef.current?.autoDetectGlyphCheckboxes?.();
  }, []);
  const handleAutoDetectCircleSlashByNumber = useCallback(() => {
    if (!window.confirm('숫자 패턴을 찾아 ⌀ 를 자동 배치하시겠습니까?')) {
      return;
    }

    wsRef.current?.autoDetectCircleSlashByNumber?.();
  }, []);

  // ===== 페이지 이동 (Footer → Workspace) =====
  const handlePrevPage = useCallback(() => {
    wsRef.current?.goPrevPage();
  }, []);
  const handleNextPage = useCallback(() => {
    wsRef.current?.goNextPage();
  }, []);
  const handlePageChange = useCallback((page: number) => {
    wsRef.current?.goToPage(page);
  }, []);

  // const selectedOverlay = wsRef.current?.getSelectedOverlay?.() ?? null;
  // const [idKeyDraft, setIdKeyDraft] = useState('');
  const updateTreeListTitleById = (
    items: any[] | undefined,
    targetId: string,
    title: string
  ): any[] | undefined => {
    if (!Array.isArray(items)) return items;

    return items.map(item => ({
      ...item,
      title: String(item.id) === String(targetId) ? title : item.title,
      children: updateTreeListTitleById(item.children, targetId, title),
    }));
  };

  useEffect(() => {
    if (!isOverlayVisible) {
      setRightClickedOverlays([]);
      setIdKeyDraftByUid({});
      setIdKeyFindText('');
      setIdKeyReplaceText('');
      setAutoGeneratedIdKeyByUid({});
      setCheckedValueDraftByUid({});
      setCheckedValueSourceIdDraftByUid({});
      setTitleDraftByUid({});
      setActiveIdKeyOverlayUid(null);
      setShowCheckboxValueFields(false);
    }
  }, [isOverlayVisible]);

  return (
    <BaseLayout>
      {/* 헤더 높이 측정용 wrapper */}
      <div ref={headerRef}>
        <EditorHeader
          selectedCategory={selectedCategory}
          onCategorySelect={handleCategorySelect}
          isOverlayVisible={isOverlayVisible}
          onToggleOverlay={handleToggleOverlay}
          totalPages={pageInfo.total}
          isPersistEnabled={isPersistEnabled}
          onTogglePersist={handleTogglePersist}
          hasPdfLoaded={hasPdfLoaded}
          onSaveTemplate={() => wsRef.current?.downloadJson()}
          onSaveTemplateAs={() => wsRef.current?.downloadJsonAs()}
          onLoadTemplate={file => {
            wsRef.current?.restoreFromJson(file);
            if (!isOverlayVisible) {
              setIsOverlayVisible(true);
            }
          }}
          sourceMode={sourceMode}
          docKey={docKey}
          onChangeDocKey={setDocKey}
          onImportPdf={file => {
            devLog('📄 [EditorPage] importPdf from header', file.name);
            wsRef.current?.loadPdfFile(file);
          }}
          onSaveFormJson={() => wsRef.current?.downloadJsonCreate()}
          // 정렬/간격/크기/초기화
          onAlignLeft={handleAlignLeft}
          onAlignHCenter={handleAlignHCenter}
          onAlignRight={handleAlignRight}
          onAlignTop={handleAlignTop}
          onAlignVCenter={handleAlignVCenter}
          onAlignBottom={handleAlignBottom}
          onDistributeHorizontally={handleDistributeHorizontally}
          onDistributeVertically={handleDistributeVertically}
          onResizePlus={handleResizePlus}
          onResizeMinus={handleResizeMinus}
          onResizeWidthPlus={handleResizeWidthPlus}
          onResizeWidthMinus={handleResizeWidthMinus}
          onResizeHeightPlus={handleResizeHeightPlus}
          onResizeHeightMinus={handleResizeHeightMinus}
          onClearPage={handleClearPage}
          onClearAll={handleClearAll}
          // 자동 체크박스 감지
          onAutoDetectGlyphCheckboxes={handleAutoDetectGlyphCheckboxes}
          // 자동 ⌀ 감지
          onAutoDetectCircleSlashByNumber={handleAutoDetectCircleSlashByNumber}
          // 줌 컨트롤
          zoomLevel={zoomLevel}
          onZoomIn={handleZoomIn}
          onZoomOut={handleZoomOut}
          onSaveConstraintJson={handleSaveConstraintJson}
          onLoadConstraintJson={handleLoadConstraintJson}
          // treelist 생성
          onCreateTreeList={() => {
            const items = wsRef.current?.getAllCircleSlashItems() ?? [];
            devWarn('[TreeList OPEN]', items);
            setTreeEditorMode('create');
            setIsTreeEditorOpen(true);
          }}
          onEditTreeList={() => {
            if (!constraintDoc?.treelist) {
              alert('기존 treelist가 없습니다. 새로 생성해야 합니다.');
              return;
            }
            setTreeEditorMode('edit');
            setIsTreeEditorOpen(true);
          }}
          onCopyPages={({ fromStart, fromEnd, insertAfter }) => {
            pushSnapshot();

            const results = wsRef.current?.copyPageRange({
              fromStart,
              fromEnd,
              insertAfter,
            });

            devLog('COPY RESULT:', results);

            if (results && Array.isArray(results)) {
              handleCopyPageResults(results);
            }
          }}
          onDeletePage={() => {
            pushSnapshot();
            const result = wsRef.current?.deleteCurrentPage();
            if (result) {
              handleDeletePageResult(result);
            }
          }}
          onUndo={handleUndo}
          onRedo={handleRedo}
          canUndo={undoStack.current.length > 0}
          canRedo={redoStack.current.length > 0}
        />
      </div>

      {/* 가운데 영역: min-h-0 + zoom>=110일 때만 overflow-auto */}
      <div
        ref={centerRef}
        className="flex flex-1 min-h-0 bg-slate-100 overflow-hidden"
      >
        <ToolPalette
          selectedCategory={selectedCategory}
          onToolSelect={handleToolSelect}
          onAddOverlay={(tool, option) =>
            wsRef.current?.addOverlay(tool, option)
          }
          isOverlayVisible={isOverlayVisible}
        />
        {/* 선택된 Overlay 속성 패널 */}
        {rightClickedOverlays.length > 0 && (
          <div className="w-80 shrink-0 min-h-0 bg-white text-sm border-r border-slate-200 flex flex-col">
            <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-200 text-xs font-semibold text-slate-700">
              <div>
                {rightClickedOverlays.every(item => item.type === 'circleslash') ? 'title 입력' : 'ID KEY 입력'}
                <span className="ml-2 text-slate-400">
                  선택 {rightClickedOverlays.length}개
                </span>
              </div>

              {hasRightClickedCheckbox && (
                <label className="flex items-center gap-1 whitespace-nowrap text-[11px] font-normal text-slate-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={showCheckboxValueFields}
                    onChange={e => setShowCheckboxValueFields(e.target.checked)}
                  />
                  체크값 설정
                </label>
              )}
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2 space-y-2">
              {rightClickedOverlays.filter(item => item.type !== 'circleslash').length > 1 && (
                <div className="rounded border border-indigo-200 bg-indigo-50 p-2">
                  <div className="mb-1 text-xs font-semibold text-indigo-800">
                    선택된 ID KEY 바꾸기
                  </div>
                  <div className="flex items-center gap-1">
                    <input
                      className="min-w-0 flex-1 border rounded px-2 py-1 text-xs"
                      placeholder="찾을 내용"
                      value={idKeyFindText}
                      onChange={e => setIdKeyFindText(e.target.value)}
                    />
                    <span className="text-slate-400">→</span>
                    <input
                      className="min-w-0 flex-1 border rounded px-2 py-1 text-xs"
                      placeholder="바꿀 내용"
                      value={idKeyReplaceText}
                      onChange={e => setIdKeyReplaceText(e.target.value)}
                    />
                    <button
                      type="button"
                      className="shrink-0 rounded bg-indigo-700 px-2 py-1 text-xs text-white hover:bg-indigo-600"
                      onClick={() => {
                        const findText = idKeyFindText.trim();
                        const replaceText = idKeyReplaceText.trim();

                        if (!findText) {
                          alert('바꿀 대상 문자열을 입력해 주세요.');
                          return;
                        }

                        const nextDraftByUid = { ...idKeyDraftByUid };
                        let changedCount = 0;

                        for (const item of rightClickedOverlays) {
                          if (item.type === 'circleslash') continue;
                          const currentValue = String(
                            nextDraftByUid[item.uid] ?? ''
                          );
                          if (!currentValue.includes(findText)) continue;

                          const nextValue = currentValue
                            .split(findText)
                            .join(replaceText);

                          if (nextValue && !/^[A-Za-z0-9_]+$/.test(nextValue)) {
                            alert(
                              `변경 결과의 ID KEY는 영문, 숫자, 언더스코어(_)만 사용할 수 있습니다.\n\n대상: ${item.id}`
                            );
                            setActiveIdKeyOverlayUid(item.uid);
                            return;
                          }

                          nextDraftByUid[item.uid] = nextValue;
                          changedCount += 1;
                        }

                        if (changedCount === 0) {
                          alert(
                            '선택된 ID KEY에서 찾을 값을 발견하지 못했습니다.'
                          );
                          return;
                        }

                        setIdKeyDraftByUid(nextDraftByUid);
                        setAutoGeneratedIdKeyByUid(prev => {
                          const next = { ...prev };
                          rightClickedOverlays.forEach(item => {
                            if (
                              String(idKeyDraftByUid[item.uid] ?? '').includes(
                                findText
                              )
                            ) {
                              next[item.uid] = false;
                            }
                          });
                          return next;
                        });
                      }}
                    >
                      바꾸기
                    </button>
                  </div>
                </div>
              )}

              {rightClickedOverlays.map((item, index) => {
                const isActive = activeIdKeyOverlayUid === item.uid;
                const isAutoGeneratedIdKey =
                  autoGeneratedIdKeyByUid[item.uid] === true;
                const hasCheckedValue = Boolean(
                  checkedValueDraftByUid[item.uid]?.trim()
                );
                const hasCheckedValueSourceId = Boolean(
                  checkedValueSourceIdDraftByUid[item.uid]?.trim()
                );

                return (
                  <div
                    key={item.uid}
                    className={
                      isActive
                        ? 'rounded border border-orange-400 bg-orange-50 p-2'
                        : 'rounded border border-slate-200 bg-white p-2'
                    }
                    onMouseEnter={() => setActiveIdKeyOverlayUid(item.uid)}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <div className="text-xs text-slate-500">
                        #{index + 1}{' '}
                        <span className="font-mono text-slate-700">
                          {item.id}
                        </span>
                      </div>

                      <div className="flex items-center gap-1 text-[11px] text-slate-400">
                        <span>{item.type}</span>
                        {isAutoGeneratedIdKey && (
                          <span className="rounded bg-amber-100 px-1 py-0.5 text-[10px] text-amber-700">
                            자동
                          </span>
                        )}
                      </div>
                    </div>

                    {item.type !== 'circleslash' && <input
                      className={`w-full border rounded px-2 py-1 text-sm ${
                        isAutoGeneratedIdKey
                          ? 'border-amber-300 bg-amber-50'
                          : ''
                      }`}
                      placeholder="id_key 입력"
                      value={idKeyDraftByUid[item.uid] ?? ''}
                      onFocus={() => setActiveIdKeyOverlayUid(item.uid)}
                      onChange={e => {
                        const value = e.target.value;

                        setIdKeyDraftByUid(prev => ({
                          ...prev,
                          [item.uid]: value,
                        }));
                        setAutoGeneratedIdKeyByUid(prev => ({
                          ...prev,
                          [item.uid]: false,
                        }));
                      }}
                    />}

                    {item.type === 'circleslash' && (
                      <input
                        className="mt-2 w-full border rounded px-2 py-1 text-sm"
                        placeholder="title 입력"
                        value={titleDraftByUid[item.uid] ?? ''}
                        onFocus={() => setActiveIdKeyOverlayUid(item.uid)}
                        onChange={e => {
                          const value = e.target.value;
                          setTitleDraftByUid(prev => ({
                            ...prev,
                            [item.uid]: value,
                          }));
                        }}
                      />
                    )}

                    {item.type === 'checkbox' && showCheckboxValueFields && (
                      <>
                        <input
                          className="mt-2 w-full border rounded px-2 py-1 text-sm disabled:bg-slate-100 disabled:text-slate-400"
                          placeholder="체크 시 저장값 입력"
                          value={checkedValueDraftByUid[item.uid] ?? ''}
                          disabled={hasCheckedValueSourceId}
                          onFocus={() => setActiveIdKeyOverlayUid(item.uid)}
                          onChange={e => {
                            const value = e.target.value;

                            setCheckedValueDraftByUid(prev => ({
                              ...prev,
                              [item.uid]: value,
                            }));
                          }}
                        />

                        <input
                          className="mt-2 w-full border rounded px-2 py-1 text-sm disabled:bg-slate-100 disabled:text-slate-400"
                          placeholder="기타 입력 텍스트박스 ID"
                          value={checkedValueSourceIdDraftByUid[item.uid] ?? ''}
                          disabled={hasCheckedValue}
                          onFocus={() => setActiveIdKeyOverlayUid(item.uid)}
                          onChange={e => {
                            const value = e.target.value;

                            setCheckedValueSourceIdDraftByUid(prev => ({
                              ...prev,
                              [item.uid]: value,
                            }));
                          }}
                        />
                      </>
                    )}
                  </div>
                );
              })}

              <div className="sticky bottom-0 z-10 -mx-3 mt-2 flex justify-end gap-2 border-t border-slate-200 bg-white px-3 py-2 shadow-[0_-4px_8px_rgba(255,255,255,0.95)]">
                {rightClickedOverlays.some(item => item.type !== 'circleslash') && (
                  <button
                    type="button"
                    className="mr-auto px-2 py-1 border border-red-300 rounded text-xs text-red-700 hover:bg-red-50"
                    onClick={() => {
                      setIdKeyDraftByUid(prev => {
                        const next = { ...prev };
                        rightClickedOverlays.forEach(item => {
                          if (item.type !== 'circleslash') next[item.uid] = '';
                        });
                        return next;
                      });
                      setAutoGeneratedIdKeyByUid(prev => {
                        const next = { ...prev };
                        rightClickedOverlays.forEach(item => {
                          if (item.type !== 'circleslash') next[item.uid] = false;
                        });
                        return next;
                      });
                    }}
                  >
                    선택 ID KEY 지우기
                  </button>
                )}
                <button
                  type="button"
                  className="px-2 py-1 border rounded text-xs"
                  onClick={() => {
                    setRightClickedOverlays([]);
                    setActiveIdKeyOverlayUid(null);
                    setShowCheckboxValueFields(false);
                    setAutoGeneratedIdKeyByUid({});
                    setIdKeyFindText('');
                    setIdKeyReplaceText('');
                    setTitleDraftByUid({});
                  }}
                >
                  닫기
                </button>

                <button
                  type="button"
                  className="px-2 py-1 border rounded text-xs bg-slate-800 text-white"
                  onClick={() => {
                    if (rightClickedOverlays.length === 0) return;

                    for (const item of rightClickedOverlays) {
                      const nextIdKey = String(
                        idKeyDraftByUid[item.uid] ?? ''
                      ).trim();

                      if (item.type !== 'circleslash' && nextIdKey && !/^[A-Za-z0-9_]+$/.test(nextIdKey)) {
                        alert(
                          `ID KEY는 영문, 숫자, 언더스코어(_)만 입력할 수 있습니다.\n\n대상: ${item.id}`
                        );
                        setActiveIdKeyOverlayUid(item.uid);
                        return;
                      }

                      const nextCheckedValue = String(
                        checkedValueDraftByUid[item.uid] ?? ''
                      ).trim();
                      const nextCheckedValueSourceId = String(
                        checkedValueSourceIdDraftByUid[item.uid] ?? ''
                      ).trim();

                      if (nextCheckedValue && nextCheckedValueSourceId) {
                        alert(
                          `체크 시 저장값과 기타 입력 텍스트박스 ID는 함께 입력할 수 없습니다.\n\n대상: ${item.id}`
                        );
                        setActiveIdKeyOverlayUid(item.uid);
                        return;
                      }

                      if (item.type === 'circleslash') {
                        const nextTitle = String(
                          titleDraftByUid[item.uid] ?? ''
                        ).trim();

                        if (!nextTitle) {
                          alert(`title은 필수입니다.\n\n대상: ${item.id}`);
                          setActiveIdKeyOverlayUid(item.uid);
                          return;
                        }
                      }
                    }

                    rightClickedOverlays.forEach(item => {
                      const nextIdKey = String(
                        idKeyDraftByUid[item.uid] ?? ''
                      ).trim();
                      const nextCheckedValue = String(
                        checkedValueDraftByUid[item.uid] ?? ''
                      ).trim();
                      const nextCheckedValueSourceId = String(
                        checkedValueSourceIdDraftByUid[item.uid] ?? ''
                      ).trim();
                      const nextTitle = String(
                        titleDraftByUid[item.uid] ?? ''
                      ).trim();

                      wsRef.current?.updateOverlayByUid?.(item.uid, {
                        ...(item.type !== 'circleslash'
                          ? { id_key: nextIdKey.length > 0 ? nextIdKey : undefined }
                          : {}),
                        ...(item.type === 'circleslash'
                          ? { title: nextTitle }
                          : {}),
                        ...(item.type === 'checkbox'
                          ? {
                              checked_value:
                                nextCheckedValue.length > 0
                                  ? nextCheckedValue
                                  : undefined,
                              checked_value_source_id:
                                nextCheckedValueSourceId.length > 0
                                  ? nextCheckedValueSourceId
                                  : undefined,
                            }
                          : {}),
                      });
                    });

                    setAutoGeneratedIdKeyByUid({});
                    setConstraintDoc(prev => {
                      if (!prev?.treelist) return prev;

                      const treelist = rightClickedOverlays
                        .filter(item => item.type === 'circleslash')
                        .reduce(
                          (items, item) =>
                            updateTreeListTitleById(
                              items,
                              item.id,
                              String(titleDraftByUid[item.uid] ?? '').trim()
                            ) ?? [],
                          prev.treelist
                        );

                      return { ...prev, treelist };
                    });

                    alert('ID KEY가 적용되었습니다.');
                  }}
                >
                  적용
                </button>
              </div>
            </div>
          </div>
        )}

        {/* PDF 영역: 확대 시 이 영역만 스크롤 */}
        <div
          ref={pdfScrollRef}
          className={`flex flex-1 min-w-0 justify-center items-start py-3 ${
            zoomLevel >= 110 ? 'overflow-auto' : 'overflow-hidden'
          }`}
        >
          <div
            style={{
              width: BASE_W * pageScale,
              height: BASE_H * pageScale,
              flexShrink: 0,
            }}
          >
            {/* 실제 PDF 페이지는 scale 로 축소/확대 */}
            <div
              style={{
                width: BASE_W,
                height: BASE_H,
                transform: `scale(${pageScale})`,
                transformOrigin: 'top left',
              }}
            >
              <EditorWorkspace
                ref={wsRef}
                sourceMode={sourceMode}
                docKey={docKey}
                onChangeDocKey={setDocKey}
                isOverlayVisible={isOverlayVisible}
                onPageInfoChange={handlePageInfoChange}
                scale={pageScale}
                constraints={constraintDoc}
                onCopyPageResult={handleCopyPageResult}
                onPasteComponentRules={({ targetPageNo, idMap, rules, sourceIds }) => {
                    if (!constraintDoc) return null;
                    const selectedIds = new Set(Object.keys(idMap));
                    const allIds = new Set<string>();
                    sourceIds.forEach(id => allIds.add(id));
                    wsRef.current?.exportFullState().overlays?.forEach((item: any) => allIds.add(String(item.id)));
                    constraintDoc.pages.forEach((page: any) => (page.components ?? []).forEach((rule: any) => allIds.add(String(rule.id))));
                    const references = (value: any): Set<string> => {
                      const result = new Set<string>();
                      const visit = (item: any, key = '') => {
                        if (typeof item === 'string') {
                          if ((key === 'id' || key === 'targetId' || key === 'sourceIds') && item) result.add(item);
                          for (const id of allIds) {
                            if (new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(id)}(?=$|[^A-Za-z0-9])`).test(item)) result.add(id);
                          }
                        } else if (Array.isArray(item)) item.forEach(child => visit(child, key));
                        else if (item && typeof item === 'object') Object.entries(item).forEach(([childKey, child]) => visit(child, childKey));
                      };
                      visit(value);
                      return result;
                    };
                    const candidates = rules.filter(rule => selectedIds.has(String(rule.id)));
                    const eligible = candidates.filter(rule => [...references(rule)].every(id => selectedIds.has(id)));
                    const copied = eligible
                      .map(rule => remapComponentRule(rule, idMap));
                    if (eligible.length < candidates.length) {
                      alert('함께 복사되지 않은 컴포넌트를 참조하는 룰은 제외되었습니다.');
                    }
                    if (!copied.length) return null;
                    setConstraintDoc(prev => {
                      const pages = [...prev.pages];
                      const index = pages.findIndex(page => Number(page.constraintPageNo) === Number(targetPageNo));
                      if (index < 0) pages.push({ constraintPageNo: targetPageNo, components: copied });
                      else pages[index] = { ...pages[index], components: [...(pages[index].components ?? []), ...copied] };
                      return { ...prev, pages };
                    });
                    return { pageNo: targetPageNo, rules: copied };
                }}
                onPasteRulesHistory={(entry, action) => {
                  setConstraintDoc(prev => {
                    const ids = new Set(entry.rules.map(rule => String(rule.id)));
                    const pages = prev.pages.map(page => {
                      if (Number(page.constraintPageNo) !== Number(entry.pageNo)) return page;
                      const remaining = (page.components ?? []).filter(rule => !ids.has(String(rule.id)));
                      return { ...page, components: action === 'redo' ? [...remaining, ...entry.rules] : remaining };
                    });
                    if (action === 'redo' && !pages.some(page => Number(page.constraintPageNo) === Number(entry.pageNo))) {
                      pages.push({ constraintPageNo: entry.pageNo, components: entry.rules });
                    }
                    return { ...prev, pages };
                  });
                }}
                onDeleteOverlayIds={handleDeletedOverlayIds}
                onOverlayPageMoves={moves => {
                  setConstraintDoc(prev => moveRulesWithComponents(prev, moves));
                }}
                onRuleOnlyOverlaysChange={items => {
                  setConstraintDoc(prev => syncRuleOnlyOverlays(prev, items));
                }}
                onDoubleClickOverlayId={id => {
                  if (!constraintSelection) return;

                  setRuleExternalInsertText({
                    value: id,
                    seq: Date.now(),
                  });
                }}
                activeIdKeyOverlayUid={activeIdKeyOverlayUid}
                onOpenConstraintEditor={({
                  constraintPageNo,
                  overlays,
                  rightClickedUid,
                }) => {
                  if (!overlays.length) return;

                  const primary =
                    overlays.find(o => o.uid === rightClickedUid) ??
                    overlays[0];

                  const orderedOverlays = [
                    primary,
                    ...overlays.filter(o => o.uid !== primary.uid),
                  ];

                  setRightClickedOverlays(
                    orderedOverlays.map(o => ({
                      uid: o.uid,
                      id: o.id,
                      type: o.type,
                      option: o.option,
                      id_key: o.id_key,
                      checked_value: o.checked_value,
                      checked_value_source_id: o.checked_value_source_id,
                      title: o.title,
                    }))
                  );

                  setIdKeyDraftByUid(
                    Object.fromEntries(
                      orderedOverlays.map((o, index) => [
                        o.uid,
                        // circleslash는 제목 편집 시 ID KEY를 자동 생성하지 않는다.
                        String(o.id_key ?? '') ||
                          (orderedOverlays.length > 1 && o.type !== 'circleslash' ? String(index + 1) : ''),
                      ])
                    )
                  );
                  setIdKeyFindText('');
                  setIdKeyReplaceText('');

                  setAutoGeneratedIdKeyByUid(
                    Object.fromEntries(
                      orderedOverlays.map(o => [
                        o.uid,
                        orderedOverlays.length > 1 && o.type !== 'circleslash' && !String(o.id_key ?? ''),
                      ])
                    )
                  );

                  setCheckedValueDraftByUid(
                    Object.fromEntries(
                      orderedOverlays.map(o => [
                        o.uid,
                        String(o.checked_value ?? ''),
                      ])
                    )
                  );

                  setCheckedValueSourceIdDraftByUid(
                    Object.fromEntries(
                      orderedOverlays.map(o => [
                        o.uid,
                        String(o.checked_value_source_id ?? ''),
                      ])
                    )
                  );

                  setTitleDraftByUid(
                    Object.fromEntries(
                      orderedOverlays.map(o => [o.uid, String(o.title ?? '')])
                    )
                  );

                  setActiveIdKeyOverlayUid(primary.uid);
                  setShowCheckboxValueFields(false);

                  const ids = overlays.map(o => o.id);

                  const existingPageRule = constraintDoc?.pages?.find(
                    p => Number(p.constraintPageNo) === Number(constraintPageNo)
                  );

                  const existingRule = existingPageRule?.components?.find(
                    c => String(c.id) === String(primary.id)
                  );

                  const draftRule =
                    existingRule ??
                    ({
                      id: primary.id,
                      ...(primary.type === 'circleslash'
                        ? { groupType: 'circleslash' }
                        : {}),
                    } as ConstraintComponentRule);

                  setConstraintHelperText('');
                  setConstraintSelection({
                    page: pageInfo.current,
                    constraintPageNo,
                    primaryId: primary.id,
                    ids,
                    mode: 'rule',
                  });

                  setConstraintEditorText(formatConstraintJson(draftRule));
                }}
                // onPdfLoadedChange={setHasPdfLoaded}
              />
            </div>
          </div>
        </div>
      </div>

      {/* constraint 편집 패널 (오버레이 우클릭 시 표시) */}
      {constraintSelection && (
        <ConstraintEditorPanel
          selection={constraintSelection}
          text={constraintEditorText}
          onChangeText={setConstraintEditorText}
          helperText={constraintHelperText}
          onChangeHelperText={setConstraintHelperText}
          externalInsertText={ruleExternalInsertText}
          onClose={() => {
            setConstraintSelection(null);
            setConstraintHelperText('');
            setRuleExternalInsertText(null);
          }}
          onRevert={() => {
            if (!constraintSelection) return;
            const { constraintPageNo, primaryId, mode } = constraintSelection;

            if (mode === 'page') {
              const pageRule = constraintDoc?.pages?.find(
                (p: any) =>
                  Number(p.constraintPageNo) === Number(constraintPageNo)
              );
              if (!pageRule) return;
              setConstraintEditorText(formatConstraintJson(pageRule));
              return;
            }

            const pageRule = constraintDoc?.pages?.find(
              (p: any) =>
                Number(p.constraintPageNo) === Number(constraintPageNo)
            );

            const existingRule = pageRule?.components?.find(
              (c: any) => String(c.id) === String(primaryId)
            );

            const draftRule =
              existingRule ??
              ({
                id: primaryId,
              } as any);

            setConstraintEditorText(formatConstraintJson(draftRule));
          }}
          onSave={() => {
            if (!constraintSelection) return;
            const { constraintPageNo, primaryId, mode } = constraintSelection;

            try {
              const rawParsed = JSON.parse(constraintEditorText || '{}') as any;

              const parsed =
                mode === 'page'
                  ? decodeRulePage(rawParsed)
                  : decodeRuleComponent(rawParsed);

              if (mode === 'page') {
                const targetConstraintPageNo = Number(
                  parsed.constraintPageNo ?? constraintPageNo
                );

                setConstraintDoc(prev => {
                  const pages = [...prev.pages];
                  const idx = pages.findIndex(
                    (p: any) =>
                      Number(p.constraintPageNo) ===
                      Number(targetConstraintPageNo)
                  );

                  const newPageObj = {
                    ...parsed,
                    constraintPageNo: targetConstraintPageNo,
                  };

                  delete newPageObj.page;

                  if (idx === -1) pages.push(newPageObj);
                  else pages[idx] = newPageObj;

                  return { ...prev, pages };
                });

                alert('해당 페이지 데이터가 저장되었습니다.');
                return;
              }

              parsed.id = primaryId;
              const pageNo = constraintPageNo;

              setConstraintDoc(prev => {
                const pages = [...prev.pages];
                const pageIndex = pages.findIndex(
                  p => Number(p.constraintPageNo) === Number(pageNo)
                );

                if (pageIndex === -1) {
                  pages.push({
                    constraintPageNo: pageNo,
                    components: [parsed],
                  });
                } else {
                  const pageRule = pages[pageIndex];
                  const comps = [...(pageRule.components || [])];
                  const compIndex = comps.findIndex(c => c.id === parsed.id);

                  if (compIndex === -1) {
                    comps.push(parsed);
                  } else {
                    comps[compIndex] = parsed;
                  }

                  pages[pageIndex] = {
                    ...pageRule,
                    components: comps,
                  };
                }

                return {
                  ...prev,
                  pages,
                };
              });

              alert('constraint가 저장되었습니다.');
            } catch (err) {
              console.error(err);
              alert('JSON 파싱에 실패했습니다. 형식을 다시 확인해 주세요.');
            }
          }}
          onAddSelectedToDialog={target => {
            if (!constraintSelection || constraintSelection.mode !== 'page') {
              return;
            }

            const selectedOverlays =
              wsRef.current?.getSelectedOverlays?.() ?? [];

            if (selectedOverlays.length === 0) {
              alert('다이얼로그에 추가할 컴포넌트를 먼저 선택해 주세요.');
              return;
            }

            try {
              const pageJson = JSON.parse(constraintEditorText || '{}') as any;
              const existingIds = new Set<string>();

              for (const dialog of pageJson[target] ?? []) {
                for (const column of dialog.columns ?? []) {
                  for (const control of column.controls ?? []) {
                    if (control?.id) existingIds.add(String(control.id));
                  }
                }
              }

              const controls = selectedOverlays
                .filter(overlay => !existingIds.has(String(overlay.id)))
                .map(overlay => ({
                  id: overlay.id,
                  type: overlay.type,
                }));

              if (controls.length === 0) {
                alert(
                  '선택한 컴포넌트는 이미 해당 다이얼로그에 추가되어 있습니다.'
                );
                return;
              }

              const column = {
                title: '',
                controls,
              };

              if (target === 'qr_dialog') {
                const qrDialog = [...(pageJson.qr_dialog ?? [])];
                const lastQrDialog = qrDialog.at(-1);

                if (lastQrDialog) {
                  // 이미 만든 QR 다이얼로그에는 컬럼만 이어서 추가한다.
                  lastQrDialog.columns = [
                    ...(lastQrDialog.columns ?? []),
                    column,
                  ];
                } else {
                  qrDialog.push({
                    qr: '',
                    title: '',
                    targetPdfPageNo: String(
                      pageJson.constraintPageNo ??
                        constraintSelection.constraintPageNo
                    ),
                    columns: [column],
                  });
                }

                pageJson.qr_dialog = qrDialog;
              } else {
                pageJson.dialog = [
                  ...(pageJson.dialog ?? []),
                  { columns: [column] },
                ];
              }

              setConstraintEditorText(formatConstraintJson(pageJson));
            } catch (err) {
              console.error(err);
              alert(
                '현재 페이지 전체 JSON이 올바른 형식이 아닙니다. JSON을 먼저 수정해 주세요.'
              );
            }
          }}
          onAppendSelectedIds={() => {
            if (!constraintSelection) return;

            const { primaryId, ids: prevIds, mode } = constraintSelection;
            const idsFromWs = wsRef.current?.getSelectedOverlayIds?.() ?? [];

            if (!idsFromWs.length) {
              alert('먼저 추가할 컴포넌트를 선택해 주세요.');
              return;
            }

            if (mode === 'page') {
              const existingRaw = constraintHelperText ?? '';
              const existing = existingRaw.trimEnd();

              const existingIds = new Set(
                Array.from(existing.matchAll(/"id"\s*:\s*"([^"]+)"/g)).map(
                  match => match[1]
                )
              );

              const appendedIds = idsFromWs
                .map(id => String(id))
                .filter(id => !existingIds.has(id));

              if (appendedIds.length === 0) {
                return;
              }

              const appendedLines = appendedIds.map(id => `"id": "${id}"`);

              const nextText =
                existing.length > 0
                  ? `${existing}\n${appendedLines.join('\n')}`
                  : appendedLines.join('\n');

              setConstraintHelperText(nextText);

              const mergedIds = Array.from(
                new Set<string>([
                  ...prevIds,
                  ...idsFromWs.map(id => String(id)),
                ])
              );

              setConstraintSelection(prev =>
                prev ? { ...prev, ids: mergedIds } : prev
              );

              return;
            }

            try {
              const raw = (constraintEditorText || '').trim();
              const base: any = raw ? JSON.parse(raw) : {};

              const mergedIds = Array.from(
                new Set<string>([
                  primaryId,
                  ...prevIds,
                  ...idsFromWs.map(id => String(id)),
                ])
              );

              setConstraintSelection(prev => {
                if (!prev) return prev;
                return { ...prev, ids: mergedIds };
              });

              base.id = primaryId;
              base.groupby = mergedIds.map(id => ({ id }));

              setConstraintEditorText(formatConstraintJson(base));
            } catch (err) {
              console.error(err);
              alert('현재 constraint 텍스트가 올바른 JSON 형식이 아닙니다.');
            }
          }}
          onDelete={() => {
            const { page, constraintPageNo, primaryId, mode } =
              constraintSelection;

            if (mode === 'page') {
              alert('페이지 전체 rule 삭제는 아직 구현하지 않았습니다.');
              return;
            }

            if (
              !window.confirm(
                `이 rule을 삭제할까요? (page: ${page}, id: ${primaryId})`
              )
            ) {
              return;
            }

            setConstraintDoc(prev => {
              const pages = [...prev.pages];
              const pageIdx = pages.findIndex(
                p => Number(p.constraintPageNo) === Number(constraintPageNo)
              );
              if (pageIdx === -1) return prev;

              const pageRule = pages[pageIdx];
              const comps = (pageRule.components || []).filter(
                (c: any) => String(c.id) !== String(primaryId)
              );

              pages[pageIdx] = {
                ...pageRule,
                components: comps,
              };

              return { ...prev, pages };
            });

            setConstraintSelection(null);
            setConstraintHelperText('');
            alert('rule 이 삭제되었습니다.');
          }}
        />
      )}

      {isTreeEditorOpen && (
        <TreeListEditorPanel
          circleSlashItems={wsRef.current?.getAllCircleSlashItems() ?? []}
          initialTree={
            treeEditorMode === 'edit' ? constraintDoc?.treelist : undefined
          }
          onSave={tree => {
            setConstraintDoc(prev => {
              if (!prev) return prev;

              return {
                ...prev,
                treelist: tree,
              };
            });

            alert('treelist가 저장되었습니다.');
          }}
          onClose={() => setIsTreeEditorOpen(false)}
        />
      )}

      {/* 🔹 Rule 목록 토글 버튼 & 패널 */}
      <button
        type="button"
        className="
          fixed
          right-4
          top-24
          z-40
          px-3
          py-1
          rounded-full
          text-[11px]
          bg-slate-800
          text-slate-100
          border border-slate-600
          hover:bg-slate-700
        "
        onClick={() => setIsRuleListOpen(prev => !prev)}
      >
        Rule 목록
      </button>

      {isRuleListOpen && (
        <ConstraintRuleListPanel
          displayPage={pageInfo.current}
          constraintPageNo={currentConstraintPageNo}
          constraintDoc={constraintDoc}
          onSelectRule={({ page, constraintPageNo, ruleId, ids }) => {
            const pageRule = constraintDoc?.pages?.find(
              (p: any) =>
                Number(p.constraintPageNo) === Number(constraintPageNo)
            );

            if (ruleId === '__PAGE_ALL__') {
              // 컴포넌트 Rule이 없어도 dialog/qr_dialog를 입력할 수 있도록
              // 현재 에디터 오버레이를 기준으로 페이지 JSON을 만들어 표시한다.
              // 저장 전 페이지 이동/도면조회도 movetopage/formdrawing에 즉시 반영된다.
              let pageJson = pageRule ?? {
                constraintPageNo,
                components: [],
              };

              try {
                const liveRuleJson = wsRef.current?.exportRuleJsonString?.();
                const liveRuleDoc = liveRuleJson
                  ? JSON.parse(liveRuleJson)
                  : null;
                const livePageRule = liveRuleDoc?.pages?.find(
                  (p: any) =>
                    Number(p.constraintPageNo) === Number(constraintPageNo)
                );

                if (livePageRule) pageJson = livePageRule;
              } catch (error) {
                console.warn(
                  '[EditorPage] 페이지 전체 Rule JSON 생성 실패:',
                  error
                );
              }

              setConstraintHelperText('');
              setConstraintSelection({
                page, // 표시용 4
                constraintPageNo, // 실제 lookup/save용 38
                primaryId: '__PAGE_ALL__',
                ids,
                mode: 'page',
              });

              setConstraintEditorText(formatConstraintJson(pageJson));
              return;
            }

            const rule = pageRule?.components?.find(
              (c: any) => String(c.id) === String(ruleId)
            );
            if (!rule) return;

            setConstraintHelperText('');
            setConstraintSelection({
              page, // 표시용 4
              constraintPageNo, // 실제 lookup/save용 38
              primaryId: ruleId,
              ids,
              mode: 'rule',
            });

            setConstraintEditorText(formatConstraintJson(rule));
          }}
          onClose={() => setIsRuleListOpen(false)}
        />
      )}

      {/* Footer 높이 측정용 wrapper */}
      <div ref={footerRef}>
        <EditorFooter
          currentFile={currentFile}
          wordCount={wordCount}
          pageCount={pageCount}
          isModified={isModified}
          currentPage={pageInfo.current}
          totalPages={pageInfo.total}
          onPrevPage={handlePrevPage}
          onNextPage={handleNextPage}
          onPageChange={handlePageChange}
        />
      </div>
    </BaseLayout>
  );
}
