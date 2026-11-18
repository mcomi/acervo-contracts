import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { before, describe, it } from 'node:test';
import YAML from 'yaml';

let contract;
let frozen;
before(async () => {
    contract = YAML.parse(await readFile(new URL('../dist/openapi.yaml', import.meta.url), 'utf8'));
    frozen = JSON.parse(
        await readFile(new URL('./fixtures/acv-31-frozen-hashes.json', import.meta.url), 'utf8'),
    );
});
const stable = (value) =>
    Array.isArray(value)
        ? value.map(stable)
        : value !== null && typeof value === 'object'
          ? Object.fromEntries(
                Object.keys(value)
                    .sort()
                    .map((key) => [key, stable(value[key])]),
            )
          : value;
const digest = (value) =>
    createHash('sha256')
        .update(JSON.stringify(stable(value)))
        .digest('hex');
const newPaths = [
    '/search/results',
    '/search/works/{workId}/copies',
    '/search/copies/{copyId}/placements',
    '/search/filter-options',
];
const resolve = (value) =>
    value.$ref
        ? value.$ref
              .split('/')
              .slice(1)
              .reduce((node, key) => node[key], contract)
        : value;
const parameter = (path, name) =>
    contract.paths[path].get.parameters.find((parameter) => parameter.name === name);

describe('Global search contract', () => {
    it('should preserve every frozen ACV-31 operation and shared model', () => {
        for (const [path, expected] of Object.entries(frozen.paths))
            assert.equal(digest(contract.paths[path]), expected, path);
        for (const [kind, values] of Object.entries(frozen.components)) {
            for (const [name, expected] of Object.entries(values))
                assert.equal(digest(contract.components[kind][name]), expected, kind + '/' + name);
        }
        assert.deepEqual(
            Object.keys(contract.paths).filter((path) => !frozen.paths[path]),
            newPaths,
        );
    });

    it('should expose only protected reads with bounded cursor parameters', () => {
        for (const path of newPaths) {
            const resource = contract.paths[path];
            assert.deepEqual(Object.keys(resource), ['get']);
            assert.equal(resource.get['x-permission'], 'search.results.read');
            assert.deepEqual(resource.get.tags, ['search']);
            const limit = parameter(path, 'limit').schema;
            assert.equal(limit.maximum, 20);
            assert.equal(limit.minimum, 1);
            assert.ok(!parameter(path, 'page'));
            assert.ok(!parameter(path, 'size'));
            assert.equal(resolve(parameter(path, 'cursor').schema).maxLength, 4096);
            assert.equal(
                resource.get.responses['200'].headers['Cache-Control'].schema.type,
                'string',
            );
            assert.match(resource.get.responses['400'].description, /search.cursor-invalid/);
        }
    });

    it('should bound nested previews independently of the top-level cursor page', () => {
        const schemas = contract.components.schemas;
        assert.equal(schemas.GlobalSearchPage.properties.items.maxItems, 20);
        assert.equal(schemas.SearchWork.properties.copies.maxItems, 3);
        assert.equal(schemas.SearchCopy.properties.placements.maxItems, 3);
        assert.equal(schemas.SearchPlacementPage.properties.items.maxItems, 20);
        assert.ok(schemas.SearchWork.properties.copiesPage);
        assert.ok(schemas.SearchCopy.properties.placementsPage);
        assert.deepEqual(schemas.SearchCursorPage.required, ['hasMore']);
        assert.ok(!schemas.GlobalSearchPage.properties.totalItems);
    });

    it('should distinguish restricted data from measured empty results and digital from playable', () => {
        const schemas = contract.components.schemas;
        assert.deepEqual(schemas.SearchAccess.required, [
            'works',
            'copies',
            'placements',
            'pendingContainers',
        ]);
        assert.deepEqual(schemas.SearchPlacementAccess.enum, ['visible', 'restricted']);
        assert.ok(!schemas.SearchWork.required.includes('copyCounts'));
        assert.ok(!schemas.SearchCopy.required.includes('placementCount'));
        assert.ok(schemas.SearchWork.properties.hasDigitalCopy);
        assert.ok(schemas.SearchPlacement.properties.containerType);
        for (const schema of [
            'SearchWork',
            'SearchCopy',
            'SearchPlacement',
            'SearchPendingContainer',
        ]) {
            for (const forbidden of ['notes', 'fileUrl', 'proxyUrl', 'isPlayable', 'isLto'])
                assert.ok(!Object.hasOwn(schemas[schema].properties, forbidden));
        }
    });

    it('should keep structured filters on all expansions and selectors read-only for readers', () => {
        for (const path of newPaths.slice(0, 3)) {
            for (const name of [
                'q',
                'family',
                'formatId',
                'areaId',
                'locationId',
                'identificationStatus',
                'onlyDigital',
            ])
                assert.ok(parameter(path, name), path + '/' + name);
        }
        assert.match(parameter(newPaths[0], 'onlyDigital').description, /independently/);
        assert.match(parameter(newPaths[0], 'locationId').description, /all descendants/);
        const selectors = contract.paths[newPaths[3]].get;
        assert.ok(
            !selectors['x-additional-permissions'].some((grant) => grant.endsWith('.manage')),
        );
        assert.equal(parameter(newPaths[3], 'kind').required, true);
        assert.match(selectors.description, /including inactive/);
        assert.deepEqual(
            contract.components.schemas.SearchPendingContainer.properties.identificationStatus.enum,
            ['pending'],
        );
    });
});
