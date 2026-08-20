export type ColleagueSortSection = {
  id: string;
  name: string;
  itemIds: string[];
  agentIds?: string[];
  collapsed?: boolean;
};

export function cloneColleagueSections<T extends ColleagueSortSection>(sections: T[]): T[];
export function sectionIdForColleagueItem<T extends ColleagueSortSection>(sections: T[], itemId: string): string;
export function placeColleagueItem<T extends ColleagueSortSection>(sections: T[], itemId: string, sectionId: string, beforeItemId?: string): T[];
