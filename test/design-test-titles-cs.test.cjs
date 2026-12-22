const test = require('node:test');
const assert = require('node:assert');
const loadTs = require('../test-support/load-ts.cjs');
const { testTitlesIn } = loadTs('src/main/designReview.ts');

const CS = `
using Xunit;
namespace Core.Tests.Run {
  public class GoblinSlotResolverTests {
    [Fact]
    public void SlotIndexFor_NullRun_UsesBoardOrder() { }

    [Theory]
    [InlineData(1)]
    public async Task SlotIndexFor_ExplicitRun_UsesRosterIds(int n) { }

    private void Helper() { }
  }
  public sealed class RunStateIsolationTests {
    [Fact] public void LastRunIsNullAtNextTestStart() { }
  }
}`;

test('C# test methods under a test attribute are titled Class.Method', () => {
  assert.deepStrictEqual(testTitlesIn('Core.Tests/Run/GoblinSlotResolverTests.cs', CS), [
    'GoblinSlotResolverTests.SlotIndexFor_NullRun_UsesBoardOrder',
    'GoblinSlotResolverTests.SlotIndexFor_ExplicitRun_UsesRosterIds',
    'RunStateIsolationTests.LastRunIsNullAtNextTestStart',
  ]);
});

test('NUnit and Unity test attributes count', () => {
  const src = 'public class T { [Test] public void A() {} [UnityTest] public IEnumerator B() { yield return null; } }';
  assert.deepStrictEqual(testTitlesIn('Assets/Tests/EditMode/T.cs', src), ['T.A', 'T.B']);
});

test('a C# file outside a test folder is not a test file', () => {
  assert.deepStrictEqual(testTitlesIn('Core/Run/GoblinSlotResolver.cs', CS), []);
});

test('JS test titles are unchanged', () => {
  assert.deepStrictEqual(testTitlesIn('test/x.test.cjs', "test('one', () => {}); it(\"two\", () => {})"), ['one', 'two']);
});
