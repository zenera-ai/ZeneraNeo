import { describe, expect, it } from 'vitest';
import { assertPageBudgetOperations, MAX_PAGE_BUDGET, parsePageBudgets } from '../src/command.ts';

describe('--pages', () => {
    it('parses repeatable operation budgets', () => {
        expect(parsePageBudgets(undefined)).toEqual({});
        expect(parsePageBudgets(['listMachines=200', 'listEvents=3'])).toEqual({
            listMachines: 200,
            listEvents: 3,
        });
    });

    it('rejects malformed, non-positive, over-limit and duplicate entries', () => {
        expect(() => parsePageBudgets(['listMachines'])).toThrow(/operationId>=<count>/);
        expect(() => parsePageBudgets(['listMachines='])).toThrow(/operationId>=<count>/);
        expect(() => parsePageBudgets(['=5'])).toThrow(/operationId/);
        expect(() => parsePageBudgets(['listMachines=0'])).toThrow(/positive whole number/);
        expect(() => parsePageBudgets(['listMachines=-2'])).toThrow(/positive whole number/);
        expect(() => parsePageBudgets(['listMachines=1.5'])).toThrow(/positive whole number/);
        expect(() => parsePageBudgets(['listMachines=ten'])).toThrow(/positive whole number/);
        expect(() => parsePageBudgets([`listMachines=${MAX_PAGE_BUDGET + 1}`])).toThrow(/at most/);
        expect(() => parsePageBudgets(['listMachines=2', 'listMachines=3'])).toThrow(
            /more than once/,
        );
    });

    it('checks the operation IDs against the loaded operations', () => {
        const operations = [{ operationId: 'listMachines' }, { operationId: 'listEvents' }];
        expect(() => assertPageBudgetOperations({ listMachines: 200 }, operations)).not.toThrow();
        expect(() =>
            assertPageBudgetOperations({ listMachines: 200, listGhosts: 4 }, operations),
        ).toThrow(/unknown operation "listGhosts"/);
    });
});
