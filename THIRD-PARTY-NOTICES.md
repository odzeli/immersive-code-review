# Third-party notices

The utility the Immersive Code Review extension ships in `skills/immersive-code-review/tool/` redistributes the
components below.
Each is used under its own license; their copyright notices are kept here.

| Component | Files in `tool/` | License | Source |
| --- | --- | --- | --- |
| TypeScript 6.0.3 | bundled into `ts-analyzer/ts-analyzer.js` | Apache-2.0 | https://github.com/microsoft/TypeScript |
| Roslyn (Microsoft.CodeAnalysis.*) | `cluster-changes/Microsoft.CodeAnalysis*.dll`, `cluster-changes/BuildHost-*/` | MIT | https://github.com/dotnet/roslyn |
| MSBuild (Microsoft.Build.Framework, Microsoft.NET.StringTools) | `cluster-changes/Microsoft.Build.Framework.dll`, `cluster-changes/Microsoft.NET.StringTools.dll` | MIT | https://github.com/dotnet/msbuild |
| MSBuild Locator | `cluster-changes/BuildHost-*/Microsoft.Build.Locator.dll` | MIT | https://github.com/microsoft/MSBuildLocator |
| Microsoft.Extensions.* | `cluster-changes/Microsoft.Extensions.*.dll` | MIT | https://github.com/dotnet/runtime |
| System.Composition.* and other .NET runtime packages | `cluster-changes/System.*.dll`, `cluster-changes/BuildHost-net472/` (`System.*.dll`, `Microsoft.Bcl.*.dll`, `Microsoft.IO.Redist.dll`) | MIT | https://github.com/dotnet/runtime |
| Microsoft.VisualStudio.SolutionPersistence | `cluster-changes/Microsoft.VisualStudio.SolutionPersistence.dll` | MIT | https://github.com/microsoft/vs-solutionpersistence |
| Humanizer | `cluster-changes/Humanizer.dll` | MIT | https://github.com/Humanizr/Humanizer |

## TypeScript

Copyright (c) Microsoft Corporation. All rights reserved.

Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an
"AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
specific language governing permissions and limitations under the License.

TypeScript's own third-party notices: https://github.com/microsoft/TypeScript/blob/main/ThirdPartyNoticeText.txt

## .NET components (Roslyn, MSBuild, MSBuild Locator, Microsoft.Extensions, System.*, SolutionPersistence)

Copyright (c) .NET Foundation and Contributors. Copyright (c) Microsoft Corporation.

Licensed under the MIT License (text below).

## Humanizer

Copyright (c) .NET Foundation and Contributors.

Licensed under the MIT License (text below).

## MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
